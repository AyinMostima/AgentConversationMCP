#!/usr/bin/env node
// Demo runner: launches the service on an isolated data directory and seeds a
// sample multi-agent handoff workflow (DATA-014) using the real operator API
// and MCP tool calls.
//
//   npm run demo                    # English sample data (default)
//   npm run demo -- --lang zh       # Simplified Chinese sample data
//   npm run demo -- --fresh         # Recreate sample data from scratch
//
// All demo files stay under .data/demo and can be deleted at any time.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const fresh = argv.includes('--fresh');
const option = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const mcpPort = option('--mcp-port', '8765');
const corePort = option('--core-port', '8766');
const lang = option('--lang', 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en';
const dataDir = join(repoRoot, '.data', 'demo');
const projectRoot = join(repoRoot, '.data', 'demo-project');
const coreUrl = `http://127.0.0.1:${corePort}`;
const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

if (fresh) {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
}

// ---- DATA-014 CSV fixtures: 12 raw rows -> 8 clean rows --------------------
const rawCsv = [
  'device,timestamp,value_ugm3',
  'A1,2026-07-01T09:00:00+08:00,12.4',
  'A1,2026-07-01T09:00:00+08:00,12.4',
  'A1,2026-07-01T10:00:00+08:00,13.1',
  'A1,2026-07-01T11:00:00+08:00,',
  'B2,2026-07-01T09:00:00+08:00,8.7',
  'B2,2026-07-01T10:00:00+08:00,9.2',
  'B2,2026-07-01T02:00:00Z,9.2',
  'B2,2026/07/01 11:00,9.9',
  'C3,2026-07-01T09:00:00+08:00,21.0',
  'C3,2026-07-01T10:00:00+08:00,20.4',
  'C3,2026-07-01T11:00:00+08:00,19.8',
  'C3,2026-07-01T12:00:00+08:00,19.1',
].join('\n') + '\n';

const cleanCsv = [
  'device,time_utc,value_ugm3',
  'A1,2026-07-01T01:00:00Z,12.4',
  'A1,2026-07-01T02:00:00Z,13.1',
  'B2,2026-07-01T01:00:00Z,8.7',
  'B2,2026-07-01T02:00:00Z,9.2',
  'C3,2026-07-01T01:00:00Z,21.0',
  'C3,2026-07-01T02:00:00Z,20.4',
  'C3,2026-07-01T03:00:00Z,19.8',
  'C3,2026-07-01T04:00:00Z,19.1',
].join('\n') + '\n';

mkdirSync(join(projectRoot, 'raw'), { recursive: true });
mkdirSync(join(projectRoot, 'out'), { recursive: true });
writeFileSync(join(projectRoot, 'raw', 'readings.csv'), rawCsv);
writeFileSync(join(projectRoot, 'out', 'readings_clean.csv'), cleanCsv);
const sha = (text) => createHash('sha256').update(text).digest('hex');

const COPY = {
  en: {
    projectSensors: 'Sensor Data Cleaning',
    projectReport: 'Quarterly Report',
    lblClaude: 'Cleaning Window',
    lblCodex1: 'Review Window',
    lblCodex2: 'Observer Window',
    lblAgy: 'Handoff Summary',
    lblGrokPending: 'Verification Bot',
    lblClaudeReport: 'Report Drafting',
    lblOld: 'Previous Window',
    lblGrokHost: 'Main Bot',
    convTitle: 'Sensor CSV Cleaning & Handoff',
    convPurpose: 'Clean 12 raw sensor rows, normalize timestamps to UTC, verify independently, and publish a handoff summary.',
    conv2Title: 'July Anomaly Investigation',
    conv3Title: 'Q3 Draft Report',
    goal: 'Clean the 12 raw sensor rows into a verified UTC dataset and deliver a traceable handoff summary.',
    opStart: 'Task **DATA-014** started. Source file is `raw/readings.csv` (12 rows). Claude handles cleaning and UTC conversion, Codex verifies the output independently, and Antigravity writes the handoff summary.',
    rawName: 'Raw Readings',
    rawSummary: 'Registered input dataset: 12 rows including duplicates, one missing value, and one invalid timestamp format.',
    prog1Stage: 'Required field check',
    prog1Summary: 'Checked required measurement fields and dropped 1 row with a missing value.',
    prog2Stage: 'Timestamp validation and deduplication',
    prog2Summary: 'Converted timestamps to UTC and deduplicated by device and normalized timestamp.',
    cleanName: 'Cleaned Readings',
    cleanSummary: 'Cleaning complete: 12 raw rows reduced to 8 UTC rows.',
    prog3Stage: 'Cleaning',
    prog3Summary: 'Cleaning finished and output artifact registered.',
    handoffBody: [
      'Cleaning output is ready for review.',
      '',
      '**Processing Steps**',
      '1. Required fields: dropped 1 row missing `value_ugm3`.',
      '2. Timestamp parsing: dropped 1 row with an invalid format (`2026/07/01 11:00`).',
      '3. Deduplication by device and UTC timestamp: dropped 2 duplicate rows.',
      '',
      '**Summary**',
      '- Row count: 12 raw rows to 8 clean rows (4 removed across non-overlapping checks).',
      '- Timezone: standardized to UTC (`2026-07-01T09:00:00+08:00` maps to `2026-07-01T01:00:00Z`).',
      '- Unit: ug/m3 unchanged.',
      '- Sort order: device ascending, timestamp ascending.',
      '',
      '```',
      'device,time_utc,value_ugm3',
      'A1,2026-07-01T01:00:00Z,12.4',
      'A1,2026-07-01T02:00:00Z,13.1',
      '...',
      '```',
      '',
      'Artifact registered at `out/readings_clean.csv` with digest metadata above.',
    ].join('\n'),
    codexAck: 'Received. Reading the output artifact independently to verify row count, key uniqueness, and reference timestamps.',
    agyWait: 'Waiting for the review decision before drafting the handoff summary.',
    claudeNote: 'Note: `B2` at 10:00 (+08:00) and `02:00Z` represent the same instant; one row was kept after deduplication.',
    reviewStage: 'Independent review',
    reviewSummary: (ok) => `Verified artifact from disk: 8 rows, unique keys, SHA-256 ${ok ? 'matches' : 'mismatches'} recorded digest.`,
    reviewDecision: 'Review passed. Verified 8 rows, unique device-UTC keys, reference timestamp `2026-07-01T01:00:00Z`, and matching file digest. Ready for the handoff summary.',
    aside1: 'For Review Window only: `C3` at 12:00 dropped noticeably below the prior three hours. Should we flag it for inspection? This does not block the current handoff.',
    aside2: 'No flag needed; that drop stays within the normal drift range for C3.',
    agyFailStage: 'Draft handoff summary',
    agyFailSummary: 'Drafting failed because `out/readings_clean.csv` was locked during read; retrying shortly.',
    agySummary: 'Retry succeeded. Handoff summary: `raw/readings.csv` (12 rows) was cleaned into `out/readings_clean.csv` (8 rows), removing 1 missing value, 1 invalid timestamp, and 2 duplicates. All timestamps are normalized to UTC with values in ug/m3. Independent verification confirmed row count, key uniqueness, timestamp conversion, and SHA-256 integrity. Apply the same ordering when appending remaining July dates.',
    agyWaitSummary: 'Summary posted and awaiting operator confirmation before archival.',
    fwdNote: 'Worth mentioning in the handoff summary',
    t1Title: 'Clean raw readings and normalize to UTC',
    t1Detail: 'Input raw/readings.csv, output out/readings_clean.csv.',
    t1Note: 'Reduced 12 rows to 8; output artifact registered.',
    t2Title: 'Verify row count, key uniqueness, and file digest',
    t2Note: 'Verification passed.',
    t3Title: 'Write handoff summary',
    t3Note: 'Draft posted; waiting for operator sign-off.',
    t4Title: 'Process remaining July dates',
    t4Detail: 'Use identical cleaning rules to keep series comparable.',
    t4Note: 'Waiting on next batch of raw files.',
    t5Title: 'Confirm whether C3 12:00 reading needs annotation',
    lobby1: 'Cleaning Window online. DATA-014 output is handed off; ping me if you need details on raw records.',
    lobby2: 'Copy that. I am handling the handoff summary once verification completes in DATA-014.',
    lobbyOp: 'Use the lobby for project-wide updates; keep task execution inside dedicated task conversations.',
    dm1: 'If anything looks off in the `B2` deduplication during review, message me here first so I can check the raw rows.',
    dm2: 'Looks solid. Both `B2` rows map to the exact same UTC timestamp.',
    urgentLobby: 'Review flagged `C3` 12:00 as out-of-range; pause citing that row in the summary until rechecked.',
    subBotName: 'data-checker',
    botReq1: 'Check row count and UTC time range of out/readings_clean.csv and report back.',
    botResp1: 'data-checker replied: 8 rows spanning 2026-07-01T01:00:00Z through 04:00:00Z, matching the registered digest.',
    botReqHold: 'Delete the data-checker sub-bot since it is no longer needed.',
    scratchTitle: 'Quick Naming Check',
    scratchPurpose: 'Align device ID formatting',
    scratchMsgs: ['Should device IDs use `A1` or `A-1`?', 'Raw files use `A1` without hyphens everywhere.', 'Confirmed: keep `A1` without hyphens and update the docs.'],
    archTitle: 'Schema Field Alignment',
    archPurpose: 'Completed',
    archMsg: 'Field names aligned; archiving this thread.',
    propTitle: 'Remaining July Sensor Cleaning',
    propGoal: 'Apply the DATA-014 pipeline to the rest of July.',
  },
  zh: {
    projectSensors: '传感器数据清洗',
    projectReport: '季度报告',
    lblClaude: '清洗窗口',
    lblCodex1: '复核窗口',
    lblCodex2: '第二窗口（旁观）',
    lblAgy: '交接摘要',
    lblGrokPending: '校验问询',
    lblClaudeReport: '报告撰写窗口',
    lblOld: '上周的旧窗口',
    lblGrokHost: '主 Bot',
    convTitle: '传感器 CSV 清洗与交接',
    convPurpose: '清洗 12 行原始读数，统一到 UTC，经独立复核后整理交接摘要。',
    conv2Title: '七月读数异常排查',
    conv3Title: '第三季度报告初稿',
    goal: '将 12 行原始读数清洗为可复核的 UTC 数据集，经独立校验后输出交接摘要。',
    opStart: '任务 **DATA-014** 启动。原始文件为 `raw/readings.csv`（共 12 行）。请 Claude 完成清洗与时区转换，Codex 复核窗口独立校验，Antigravity 输出交接摘要。',
    rawName: '原始读数',
    rawSummary: '已登记输入文件：12 行，含重复记录、1 行缺测和 1 行非法时间戳。',
    prog1Stage: '必填字段检查',
    prog1Summary: '完成必填测量值检查，剔除 1 行缺测记录。',
    prog2Stage: '时间戳校验与去重',
    prog2Summary: '全部时间戳已转为 UTC，并按设备与标准化时间去重。',
    cleanName: '清洗后读数',
    cleanSummary: '清洗完成：12 行整理为 8 行，时间戳统一为 UTC。',
    prog3Stage: '清洗',
    prog3Summary: '清洗完成并已登记输出产物。',
    handoffBody: [
      '清洗结果已交接，请复核。',
      '',
      '**处理步骤**',
      '1. 必填字段检查：剔除 1 行缺少测量值的记录。',
      '2. 时间戳校验：剔除 1 行格式无效的时间戳（`2026/07/01 11:00`）。',
      '3. 按设备和 UTC 时间去重：剔除 2 行重复记录。',
      '',
      '**处理结果**',
      '- 行数：12 行降至 8 行，共剔除 4 行，各项计数互不重叠。',
      '- 时区：全部转换为 UTC，参照点 `2026-07-01T09:00:00+08:00` 对应 `2026-07-01T01:00:00Z`。',
      '- 单位：保持 ug/m3。',
      '- 排序：按设备升序、时间升序排列。',
      '',
      '```',
      'device,time_utc,value_ugm3',
      'A1,2026-07-01T01:00:00Z,12.4',
      'A1,2026-07-01T02:00:00Z,13.1',
      '...',
      '```',
      '',
      '产物路径为 `out/readings_clean.csv`，校验摘要见上方产物卡片。',
    ].join('\n'),
    codexAck: '收到，开始独立读取产物并核对行数、主键唯一性和参照时间点。',
    agyWait: '待复核结论确认后开始撰写交接摘要。',
    claudeNote: '补充：`B2` 的 10:00（+08:00）与 `02:00Z` 对应同一时刻，去重后保留一条。',
    reviewStage: '独立复核',
    reviewSummary: (ok) => `已读取磁盘产物并重新校验：8 行，主键唯一，SHA-256 与登记值${ok ? '一致' : '不一致'}。`,
    reviewDecision: '复核通过。已确认 8 行记录、设备与 UTC 时间组合唯一、参照时间点为 `2026-07-01T01:00:00Z`，文件摘要一致，可进入交接摘要阶段。',
    aside1: '仅发给复核窗口：`C3` 的 12:00 读数较前三小时偏低，是否需要单独标注观察？不影响当前交接。',
    aside2: '无需额外标注，该变化在设备正常波动范围内。',
    agyFailStage: '生成交接摘要',
    agyFailSummary: '读取 `out/readings_clean.csv` 时文件被占用，稍后重试。',
    agySummary: '重试完成。交接摘要：本次将 `raw/readings.csv` 中的 12 行原始读数清洗为 `out/readings_clean.csv` 中的 8 行有效记录，依次剔除缺测 1 行、非法时间戳 1 行与重复记录 2 行；全部时间已统一为 UTC，单位保持 ug/m3。复核方已独立确认行数、主键唯一性、参照时间点和文件摘要，结论为通过。后续追加七月其余日期数据时沿用相同处理顺序。',
    agyWaitSummary: '摘要已发送，等待操作员确认归档。',
    fwdNote: '撰写摘要时可顺带说明',
    t1Title: '清洗原始读数并统一为 UTC',
    t1Detail: '输入 raw/readings.csv，输出 out/readings_clean.csv。',
    t1Note: '12 行清洗为 8 行，产物已登记。',
    t2Title: '独立复核行数、主键唯一性与文件摘要',
    t2Note: '复核通过。',
    t3Title: '撰写交接摘要',
    t3Note: '初稿已发出，待操作员确认。',
    t4Title: '补充七月其余日期数据',
    t4Detail: '沿用同一清洗顺序，保持口径一致。',
    t4Note: '等待下一批原始文件。',
    t5Title: '确认 C3 设备 12:00 读数是否需要标注',
    lobby1: '清洗窗口已上线。DATA-014 清洗结果已交接，如需原始文件细节可直接联系。',
    lobby2: '收到，复核结论出来后我会在 DATA-014 里提交交接摘要。',
    lobbyOp: '公共频道用于项目内同步通知，具体任务请在对应任务对话中推进。',
    dm1: '复核 `B2` 去重结果时如有疑问请先私聊我，我核对原始行后再回公屏。',
    dm2: '已核对，`B2` 两条记录确为同一时刻。',
    urgentLobby: '复核发现 `C3` 设备 12:00 读数超出量程，摘要请暂缓引用该行。',
    subBotName: '数据核对',
    botReq1: '核对 out/readings_clean.csv 的行数和时间范围并回报结果。',
    botResp1: '数据核对回复：共 8 行，时间范围 2026-07-01T01:00:00Z 至 04:00:00Z，与登记一致。',
    botReqHold: '删除数据核对子 Bot，当前已不再使用。',
    scratchTitle: '临时讨论',
    scratchPurpose: '核对设备编号格式',
    scratchMsgs: ['设备编号统一采用 `A1` 还是 `A-1`？', '原始文件全部采用不带短横线的 `A1`。', '确认采用 `A1`，文档同步更新。'],
    archTitle: '接口字段对齐',
    archPurpose: '已完成',
    archMsg: '字段已对齐，归档此对话。',
    propTitle: '七月其余日期数据清洗',
    propGoal: '沿用 DATA-014 流程清洗七月其余日期读数。',
  },
}[lang];

// ---- who wrote where, for the page of folders: read by the service when it starts -----------
if (fresh) {
  const box = join(dataDir, 'places');
  mkdirSync(join(box, 'ledger'), { recursive: true });
  mkdirSync(join(dataDir, 'exec'), { recursive: true });
  const pad = (value) => String(value).padStart(2, '0');
  const hoursAgo = (count) => new Date(Date.now() - count * 3_600_000);
  const dayName = (at) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const days = new Map();
  const wrote = (who, path, hours, counts, via, subs = []) => {
    for (const ago of hours) {
      const at = hoursAgo(ago);
      const day = days.get(dayName(at)) ?? days.set(dayName(at), { rows: new Map(), made: {}, free: {} }).get(dayName(at));
      const folder = path.replaceAll('\\', '/').toLowerCase();
      const id = [who.client, who.session, '', folder].join('|');
      const row = day.rows.get(id) ?? { id, ...who, folder, path, hours: {}, via: {}, subs };
      row.hours[at.getHours()] = (row.hours[at.getHours()] ?? 0) + 1 + ((ago * 7) % 5);
      for (const [name, count] of Object.entries(counts)) row[name] = (row[name] ?? 0) + count;
      for (const name of via) row.via[name] = (row.via[name] ?? 0) + 1;
      const iso = at.toISOString();
      if (row.first === undefined || iso < row.first) row.first = iso;
      if (row.last === undefined || iso > row.last) row.last = iso;
      day.rows.set(id, row);
    }
  };
  const lead = { client: 'claude', session: 'demo-claude-1', window: 'claude' };
  const builder = { client: 'codex', session: 'demo-codex-1', window: 'codex' };
  const checker = { client: 'antigravity', session: 'demo-agy-1', window: 'checker' };
  wrote(lead, 'D:\\work\\sensors\\clean-v3', [0.2, 1, 2, 3, 5, 6, 9, 27, 30, 52, 75, 76], { writes: 9, makes: 1 }, ['Write', 'python'], ['sub-1', 'sub-2']);
  wrote(lead, 'D:\\work\\report\\figures', [2, 3, 28, 53], { writes: 4, runs: 1 }, ['python']);
  wrote(builder, 'D:\\work\\sensors\\clean-v3\\review', [0.5, 1, 4, 5, 29, 100], { writes: 6, removes: 1 }, ['apply_patch']);
  wrote(builder, 'D:\\work\\sensors\\clean-v3\\tables', [1, 4], { writes: 3 }, ['apply_patch', 'node']);
  wrote(builder, 'D:\\scratch\\bench', [4, 5], { writes: 2, makes: 1, runs: 2 }, ['cmake']);
  wrote(checker, 'D:\\data\\sensors-2025', [6, 7, 31, 54], { writes: 1 }, ['write_to_file']);
  // Two folders that were made and left: a renamed copy and one nobody registered.
  for (const name of ['clean_backup_0712', 'tmp_plots']) {
    const left = join(projectRoot, 'left', name);
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, 'notes.txt'), 'left over\n');
    const at = hoursAgo(30);
    (days.get(dayName(at)) ?? days.set(dayName(at), { rows: new Map(), made: {}, free: {} }).get(dayName(at))).made[left.replaceAll('\\', '/').toLowerCase()] = { at: at.toISOString(), client: 'codex', session: 'demo-codex-1', window: 'codex', via: 'robocopy' };
  }
  for (let ago = 13; ago >= 0; ago -= 1) {
    const name = dayName(hoursAgo(ago * 24));
    const day = days.get(name) ?? days.set(name, { rows: new Map(), made: {}, free: {} }).get(name);
    day.free = { 'C:': 96 - ago * 1.4, 'F:': 410 - ((ago * 37) % 90) };
    if (day.rows.size === 0) wrote(lead, 'D:\\work\\sensors\\clean-v3', [ago * 24 + 0.1], { writes: 6 + ((ago * 11) % 17) }, ['Write']);
  }
  for (const [day, kept] of days) writeFileSync(join(box, 'ledger', `${day}.json`), JSON.stringify({ day, rows: [...kept.rows.values()], made: kept.made, free: kept.free, done: [] }));
  const job = (name, ago, more) => ({ run_id: `exec-demo-${name}`, name, target: 'hpc:pi@demo', state: 'done', exit: 0, started_at: hoursAgo(ago).toISOString(), ended_at: hoursAgo(ago - 1).toISOString(), run_dir: `/lustre/home/demo/agora/work/exec-demo-${name}`, owner: { window: 'claude' }, settled: true, ...more });
  writeFileSync(join(dataDir, 'exec', 'jobs.json'), JSON.stringify([
    job('clean-july', 6, { results: 'b2:demo/20_CORE/sensors/clean-july', check: { verified: true, kept_at: 'b2:demo/20_CORE/sensors/clean-july' }, cleanup: { removed: true } }),
    job('fit-trial', 20, { exit: 2, state: 'failed', results: 'b2:demo/50_RUNS/sensors/fit-trial' }),
  ]));
  writeFileSync(join(box, 'tasks.json'), JSON.stringify({ at: new Date().toISOString(), tasks: [['\\Sensors nightly import', ['d:/work/sensors/clean-v3/import.ps1']]] }));
}

// ---- how full the folders are, and programs that have been seen for a while -----------------
if (fresh) {
  const GB = 1024 ** 3;
  const box = join(dataDir, 'places');
  mkdirSync(join(box, 'survey'), { recursive: true });
  const at = (hours) => Math.floor((Date.now() - hours * 3_600_000) / 1000);
  const node = (n, size, f, hours, k = []) => ({ n, b: Math.round(size * GB), o: 0, f, d: k.length, t: at(hours), ...(k.length > 0 ? { k } : {}) });
  const counted = (path, ago, tree, before) => {
    const key = path.replaceAll('\\', '/').toLowerCase().replace(/\/$/, '');
    writeFileSync(join(box, 'survey', `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`), JSON.stringify({ key, at: Date.now() - ago * 3_600_000, took: 2400, tree, denied: [], before: { at: Date.now() - (ago + 168) * 3_600_000, bytes: Math.round(before * GB) } }));
  };
  counted('D:\\work', 3, node('', 71.6, 26_900, 0.2, [
    node('sensors', 52.1, 17_400, 0.2, [node('clean-v3', 2.4, 812, 0.2), node('clean-v2', 1.8, 700, 480), node('raw', 47.9, 15_888, 90)]), node('report', 19.5, 9_500, 2, [node('old-copy', 11.7, 9_120, 900), node('figures', 5.1, 260, 2), node('tables', 2.7, 120, 30)]),
  ]), 58.3);
  counted(projectRoot, 20, node('', 0.01, 24, 20, [node('left', 0.005, 2, 30)]), 0.01);
  // The same numbers as scripts/demo-tools.mjs gives them.
  const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const id = (pid, hours = 3) => `${pid}:${day - hours * 3_600_000 + pid}`;
  const minutes = Array.from({ length: 30 }, (_, n) => Date.now() - (30 - n) * 60_000);
  writeFileSync(join(box, 'programs.json'), JSON.stringify({
    still: Object.fromEntries([[id(250, 30), 9], [id(260, 52), 20], [id(270, 41), 31]].map(([name, hours]) => [name, { at: Date.now() - hours * 3_600_000, cpu_ms: 8200, moved: 4_000_000 }])),
    points: { [id(210)]: minutes.map((each, n) => [each, 42 + ((n * 7) % 15), 0]), [id(220)]: minutes.map((each, n) => [each, 5 + (n % 4), 60 + ((n * 11) % 27)]), [id(230)]: minutes.map((each, n) => [each, 1 + (n % 5), 0]) },
    meter: minutes.map((each, n) => [each, 58 + ((n * 13) % 24), 64 + ((n * 7) % 25), (33 + (n % 6)) * GB]), told: {}, spared: {},
  }));
}

// ---- service ---------------------------------------------------------------
// ---- old conversations: a home folder of the demo's own, with sizes written larger than the files -----------
const oldHome = join(dataDir, 'home');
if (fresh) {
  const day = 86_400_000;
  const items = [];
  let count = 0;
  const number = () => `00000000-0000-4000-8000-${String(count += 1).padStart(12, '0')}`;
  const put = (path, age) => { const at = join(oldHome, path); mkdirSync(join(at, '..'), { recursive: true }); writeFileSync(at, 'demo'); const when = new Date(Date.now() - age * day); utimesSync(at, when, when); return statSync(at).mtimeMs; };
  const add = (g, path, size, age, more = {}) => {
    const inner = /\.\w+$/.test(path) ? path : join(path, 'summary.json');
    const seen = put(inner, age);
    items.push({ g, id: number(), path: join(oldHome, path), paths: [join(oldHome, path)], bytes: Math.round(size * 1024 ** 3), files: 1, seen, last: seen, ...more });
  };
  const talks = lang === 'zh' ? ['传感器数据清洗方案', '七月报告图表', '部署脚本排错', '会议纪要整理', '字段命名讨论', '接口测试'] : ['Plan for cleaning the readings', 'Charts for the July report', 'Fixing the deploy script', 'Meeting notes', 'Naming the fields', 'Trying the API'];
  for (let n = 0; n < 34; n += 1) {
    const age = 3 + ((n * 23) % 190);
    add('claude-tasks', `.claude/projects/D--work-sensors/${number()}/subagents/agent-demo${n}.jsonl`, 0.02 + (n % 7) * 0.05, age, { cwd: 'D:\\work\\sensors' });
    add('codex-tasks', `.codex/sessions/2026/${String(1 + (n % 12)).padStart(2, '0')}/01/rollout-2026-01-01T00-00-00-${number()}.jsonl`, 0.1 + (n % 9) * 0.17, age, { cwd: n % 2 === 0 ? 'D:\\work\\sensors' : 'D:\\work\\report' });
    if (n % 2 === 0) add('agy-tasks', `.gemini/antigravity-cli/conversations/${number()}.db`, 0.05 + (n % 5) * 0.12, age);
    if (n % 3 === 0) add('grok-tasks', `.grok/sessions/D%3A/${number()}`, 0.01 + (n % 4) * 0.02, age, { cwd: 'D:\\work\\report' });
    if (n % 2 === 1) add('claude-talks', `.claude/projects/D--work-report/${number()}.jsonl`, 0.1 + (n % 6) * 0.14, age + 30, { title: talks[n % 6], cwd: 'D:\\work\\report', ...(n === 5 ? { open: true } : {}) });
    if (n % 4 === 1) add('codex-talks', `.codex/sessions/2026/02/02/rollout-2026-02-02T00-00-00-${number()}.jsonl`, 0.05 + (n % 5) * 0.06, age + 30, { title: talks[(n + 2) % 6], cwd: 'D:\\work\\sensors', ...(n === 9 ? { pin: true } : {}) });
    if (n % 5 === 1) add('agy-talks', `.gemini/antigravity/conversations/${number()}.db`, 0.2 + (n % 3) * 0.4, age + 30, { title: talks[(n + 4) % 6] });
  }
  for (const [path, size, title] of [['AppData/Local/pip/cache', 1.9, 'pip'], ['AppData/Local/npm-cache/_cacache', 0.8, 'npm']]) add('caches', path, size, 4, { title });
  // Logs of the programs, one entry for each day of each program, as the look finds them.
  const logDirs = { Claude: '.claude/debug', Codex: '.codex/log', Grok: '.grok/logs', Antigravity: '.gemini/antigravity-cli/log', npm: 'AppData/Local/npm-cache/_logs' };
  for (const [n, [what, age, size]] of [['Claude', 1, 0.04], ['Codex', 2, 0.31], ['Codex', 9, 0.22], ['Claude', 17, 0.12], ['Codex', 19, 0.64], ['Grok', 21, 0.03], ['Antigravity', 26, 0.09], ['npm', 33, 0.02], ['Codex', 41, 0.48], ['Claude', 58, 0.07]].entries()) {
    const seen = put(`${logDirs[what]}/demo-${n}.log`, age);
    const dayOf = new Date(seen).toISOString().slice(0, 10);
    const dir = join(oldHome, logDirs[what]);
    items.push({ g: 'logs', id: `${what} ${dayOf}`, path: join(dir, `(${dayOf})`), paths: [dir], day: dayOf, title: what, bytes: Math.round(size * 1024 ** 3), files: 1 + (n % 4), seen, last: seen });
  }
  const box = join(dataDir, 'places', 'old');
  mkdirSync(box, { recursive: true });
  // One group is cleared by itself; it was, a few hours ago, so that nothing goes while the demo is looked at.
  writeFileSync(join(box, 'did.json'), JSON.stringify({ 'grok-tasks': Date.now() - 3 * 3_600_000 }));
  writeFileSync(join(box, 'list.json'), JSON.stringify({ at: new Date(Date.now() - 50 * 60_000).toISOString(), items, unclear: {}, faults: [] }));
  writeFileSync(join(box, 'asked.json'), JSON.stringify({ 'agy-tasks': { by: 'checker', at: new Date(Date.now() - 2 * 3_600_000).toISOString(), items: 9, gb: 2.3 } }));
  writeFileSync(join(box, 'runs.json'), JSON.stringify([{ run: 'old_20260101T000000', at: new Date(Date.now() - 9 * day).toISOString(), by: 'operator', groups: ['codex-tasks'], removed: 1284, gb: 12.6, stays: { 'used again': 3 } }]));
}

const service = spawn(process.execPath, [join(repoRoot, 'src', 'mcp', 'server.mjs'), '--data-dir', dataDir, '--mcp-port', mcpPort, '--core-port', corePort], { stdio: 'inherit', env: { ...process.env, ACM_OLD_HOME: oldHome, ACM_DEMO_TOOLS: join(repoRoot, 'scripts', 'demo-tools.mjs'), ACM_DEMO_DIR: dataDir, ACM_CORE_EXE: process.env.ACM_CORE_EXE ?? join(repoRoot, 'build', 'windows-dev', 'RelWithDebInfo', 'acm-core.exe') } });
service.on('exit', (code) => process.exit(code ?? 0));
for (let attempt = 0; ; attempt += 1) {
  try {
    if ((await fetch(`http://127.0.0.1:${mcpPort}/healthz`)).ok) {
      break;
    }
  } catch {
    if (attempt > 150) {
      throw new Error('service failed to start');
    }
  }
  await new Promise((done) => setTimeout(done, 100));
}
const adminToken = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();

async function admin(method, path, body) {
  const response = await fetch(`${coreUrl}${path}`, { method, headers: { 'content-type': 'application/json', 'x-acm-admin-token': adminToken }, body: body === undefined ? undefined : JSON.stringify(body) });
  const envelope = await response.json();
  if (!envelope.ok) {
    throw new Error(`${method} ${path}: ${envelope.error.code} ${envelope.error.message}`);
  }
  return envelope.result;
}
async function connect(token) {
  const client = new Client({ name: 'acm-demo', version: '0.0.1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
async function tool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(`${name}: ${JSON.stringify(result.structuredContent)}`);
  }
  return result.structuredContent;
}

async function seed() {
  // Lift flood limits while seeding batch demo traffic, then restore defaults below.
  await admin('PUT', '/api/v1/settings', { message_rate_per_minute: 0, message_rate_per_hour: 0 });
  await admin('POST', '/api/v1/projects', { project_id: 'prj_sensors', name: COPY.projectSensors, root_path: projectRoot });
  await admin('POST', '/api/v1/projects', { project_id: 'prj_report', name: COPY.projectReport });
  for (const agent of [
    { agent_id: 'agt_claude', provider: 'anthropic', client_kind: 'claude-desktop', display_name: 'Claude' },
    { agent_id: 'agt_codex', provider: 'openai', client_kind: 'codex-desktop', display_name: 'Codex' },
    { agent_id: 'agt_antigravity', provider: 'google', client_kind: 'antigravity', display_name: 'Antigravity' },
    { agent_id: 'agt_grok', provider: 'xai', client_kind: 'grok-bot', display_name: 'Grok Bot' },
  ]) {
    await admin('POST', '/api/v1/agents', agent);
  }

  const sessions = {};
  const clients = {};
  const tokens = {};
  const pair = async (key, agent, label, project = 'prj_sensors') => {
    const pairing = await admin('POST', '/api/v1/pairings', { agent_id: agent, project_id: project, label });
    sessions[key] = pairing.session_id;
    tokens[key] = pairing.token;
    clients[key] = await connect(pairing.token);
    return pairing;
  };
  const activate = async (key, kind, cwd) => {
    await tool(clients[key], 'request_pairing', { client_kind: kind, cwd, run_id: `pid-${1000 + Object.keys(sessions).length * 137}` });
  };
  await pair('claude', 'agt_claude', COPY.lblClaude);
  await activate('claude', 'claude-desktop', projectRoot);
  await pair('codex1', 'agt_codex', COPY.lblCodex1);
  await activate('codex1', 'codex-desktop', projectRoot);
  await pair('codex2', 'agt_codex', COPY.lblCodex2);
  await activate('codex2', 'codex-desktop', 'C:\\Projects\\other-task');
  await pair('agy', 'agt_antigravity', COPY.lblAgy);
  await activate('agy', 'antigravity', projectRoot);
  // Which model is at work, as each client would report it. One session reports none.
  await tool(clients.claude, 'check_in', { model: 'claude-sonnet-4-6' });
  await tool(clients.codex1, 'check_in', { model: 'gpt-5-codex' });
  await tool(clients.agy, 'check_in', { model: 'gemini-3-pro' });

  // Seed one pending approval, one issued-but-unconnected pairing, and one revoked session.
  await admin('PUT', '/api/v1/settings', { open_mode: false });
  await pair('grok', 'agt_grok', COPY.lblGrokPending);
  await tool(clients.grok, 'request_pairing', { client_kind: 'grok-bot', cwd: 'C:\\Projects\\bot-workspace', external_session_id: 'grok-thread-7f3a91' });
  await admin('PUT', '/api/v1/settings', { open_mode: true });
  await pair('claude2', 'agt_claude', COPY.lblClaudeReport, 'prj_report');
  const old = await pair('old', 'agt_codex', COPY.lblOld);
  await activate('old', 'codex-desktop', projectRoot);
  await admin('POST', `/api/v1/sessions/${old.session_id}/revoke`);

  const conversation = await admin('POST', '/api/v1/conversations', { project_id: 'prj_sensors', task_code: 'DATA-014', title: COPY.convTitle, purpose: COPY.convPurpose });
  const id = conversation.conversation_id;
  await admin('PUT', `/api/v1/conversations/${id}/members`, {
    expected_version: 1,
    members: [
      { session_id: sessions.claude },
      { session_id: sessions.codex1 },
      { session_id: sessions.codex2, can_write: false },
      { session_id: sessions.agy },
    ],
  });
  await admin('POST', '/api/v1/conversations', { project_id: 'prj_sensors', task_code: 'DATA-015', title: COPY.conv2Title });
  await admin('POST', '/api/v1/conversations', { project_id: 'prj_report', task_code: 'RPT-003', title: COPY.conv3Title });
  await admin('PUT', `/api/v1/conversations/${id}/goal`, { goal: COPY.goal });

  let n = 0;
  const key = () => `demo-${++n}`;
  const send = (who, body, extra = {}) => tool(clients[who], 'send_message', { conversation_id: id, body, idempotency_key: key(), ...extra });

  await admin('POST', `/api/v1/conversations/${id}/messages`, { body: COPY.opStart, kind: 'handoff', idempotency_key: key() });

  const rawArtifact = await tool(clients.claude, 'publish_artifact', { conversation_id: id, name: COPY.rawName, relative_path: 'raw\\readings.csv', direction: 'input', format: 'csv', row_count: 12, unit: 'ug/m3', timezone: 'Asia/Shanghai', summary: COPY.rawSummary, idempotency_key: key() });
  await tool(clients.claude, 'report_progress', { conversation_id: id, stage: COPY.prog1Stage, run_state: 'running', summary: COPY.prog1Summary, percent: 35, count_done: 4, count_total: 12, artifact_ids: [rawArtifact.payload.artifact_id], idempotency_key: key() });
  await tool(clients.claude, 'report_progress', { conversation_id: id, stage: COPY.prog2Stage, run_state: 'running', summary: COPY.prog2Summary, percent: 80, count_done: 10, count_total: 12, idempotency_key: key() });
  const cleanArtifact = await tool(clients.claude, 'publish_artifact', { conversation_id: id, name: COPY.cleanName, relative_path: 'out\\readings_clean.csv', direction: 'output', format: 'csv', sha256: sha(cleanCsv), row_count: 8, unit: 'ug/m3', timezone: 'UTC', summary: COPY.cleanSummary, idempotency_key: key() });
  await tool(clients.claude, 'report_progress', { conversation_id: id, stage: COPY.prog3Stage, run_state: 'completed', summary: COPY.prog3Summary, percent: 100, count_done: 12, count_total: 12, artifact_ids: [cleanArtifact.payload.artifact_id], idempotency_key: key() });

  const handoff = await send('claude', COPY.handoffBody, { kind: 'handoff' });

  await Promise.all([
    send('codex1', COPY.codexAck, { reply_to_message_id: handoff.message_id }),
    send('agy', COPY.agyWait),
    send('claude', COPY.claudeNote),
  ]);

  await tool(clients.codex1, 'read_messages', { conversation_id: id, after_seq: 0, limit: 200 });
  await tool(clients.codex1, 'acknowledge_message', { message_id: handoff.message_id });
  await tool(clients.agy, 'read_messages', { conversation_id: id, after_seq: 0, limit: 200 });
  const verified = await tool(clients.codex1, 'get_artifact', { artifact_id: cleanArtifact.payload.artifact_id });
  await tool(clients.codex1, 'report_progress', { conversation_id: id, stage: COPY.reviewStage, run_state: 'completed', summary: COPY.reviewSummary(verified.current.matches_recorded_sha256), percent: 100, artifact_ids: [cleanArtifact.payload.artifact_id], idempotency_key: key() });
  await send('codex1', COPY.reviewDecision, { kind: 'decision', reply_to_message_id: handoff.message_id });

  const aside = await send('claude', COPY.aside1, { recipient_session_ids: [sessions.codex1] });
  await send('codex1', COPY.aside2, { recipient_session_ids: [sessions.claude] });

  await tool(clients.agy, 'report_progress', { conversation_id: id, stage: COPY.agyFailStage, run_state: 'failed', summary: COPY.agyFailSummary, idempotency_key: key() });
  await send('agy', COPY.agySummary);
  await tool(clients.agy, 'report_progress', { conversation_id: id, stage: COPY.agyFailStage, run_state: 'waiting', summary: COPY.agyWaitSummary, idempotency_key: key() });

  await tool(clients.codex1, 'forward_message', { message_id: aside.message_id, recipient_session_ids: [sessions.agy], note: COPY.fwdNote, idempotency_key: key() });

  const cleaning = await tool(clients.claude, 'create_task', { conversation_id: id, title: COPY.t1Title, detail: COPY.t1Detail, assignee_session_id: 'me' });
  await tool(clients.claude, 'update_task', { task_id: cleaning.task_id, status: 'done', note: COPY.t1Note });
  const review = await tool(clients.codex1, 'create_task', { conversation_id: id, title: COPY.t2Title, assignee_session_id: 'me' });
  await tool(clients.codex1, 'update_task', { task_id: review.task_id, status: 'done', note: COPY.t2Note });
  const summary = await tool(clients.agy, 'create_task', { conversation_id: id, title: COPY.t3Title, assignee_session_id: 'me' });
  await tool(clients.agy, 'update_task', { task_id: summary.task_id, note: COPY.t3Note });
  const more = await tool(clients.codex1, 'create_task', { conversation_id: id, title: COPY.t4Title, detail: COPY.t4Detail, assignee_session_id: 'me' });
  await tool(clients.codex1, 'update_task', { task_id: more.task_id, status: 'blocked', note: COPY.t4Note });
  await tool(clients.claude, 'create_task', { conversation_id: id, title: COPY.t5Title });

  const lobby = (await tool(clients.claude, 'list_conversations', {})).conversations.find((entry) => entry.kind === 'lobby');
  await tool(clients.claude, 'send_message', { conversation_id: lobby.conversation_id, body: COPY.lobby1, idempotency_key: key() });
  await tool(clients.agy, 'send_message', { conversation_id: lobby.conversation_id, body: COPY.lobby2, idempotency_key: key() });
  await admin('POST', `/api/v1/conversations/${lobby.conversation_id}/messages`, { body: COPY.lobbyOp, idempotency_key: key() });
  await tool(clients.claude, 'direct_message', { to_session_id: sessions.codex1, body: COPY.dm1, idempotency_key: key() });
  await tool(clients.codex1, 'direct_message', { to_session_id: sessions.claude, body: COPY.dm2, idempotency_key: key() });

  const hook = async (who, body) => {
    const response = await fetch(`${coreUrl}/internal/v1/hook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens[who]}` }, body: JSON.stringify(body) });
    if (!response.ok) {
      throw new Error(`hook ${body.event} for ${who}: HTTP ${response.status}`);
    }
  };
  // The Claude conversation is open before the urgent message arrives: a window is
  // only interrupted by what was sent while it existed.
  await hook('claude', { event: 'start', client: 'claude', client_session: 'demo-claude-conversation', cwd: projectRoot });
  // Urgent interrupts whom it names: here the Claude session, whose conversation is then continued.
  await tool(clients.codex1, 'send_message', { conversation_id: lobby.conversation_id, body: COPY.urgentLobby, urgent: true, recipient_session_ids: [sessions.claude], idempotency_key: key() });
  await hook('claude', { event: 'stop', client: 'claude', client_session: 'demo-claude-conversation', cwd: projectRoot });
  await hook('claude', { event: 'watch', client: 'claude', client_session: 'demo-claude-conversation', watch_id: 'demo-watcher', fresh: true });
  await hook('agy', { event: 'prompt', client: 'antigravity', client_session: 'demo-antigravity-conversation' });
  await admin('PUT', `/api/v1/sessions/${sessions.codex2}`, { linked: false });

  await pair('grokhost', 'agt_grok', COPY.lblGrokHost);
  await activate('grokhost', 'grok-bot', projectRoot);
  await tool(clients.grokhost, 'bot_pull', {});
  const asked = await tool(clients.codex1, 'bot_request', { action: 'send_to_bot', bot: COPY.subBotName, text: COPY.botReq1, idempotency_key: key() });
  await tool(clients.grokhost, 'bot_pull', {});
  await tool(clients.grokhost, 'bot_respond', { request_id: asked.request_id, result: COPY.botResp1 });
  await tool(clients.claude, 'bot_request', { action: 'ask', text: COPY.botReqHold, idempotency_key: key() });

  const scratch = await admin('POST', '/api/v1/conversations', { project_id: 'prj_sensors', task_code: 'TMP-01', title: COPY.scratchTitle, purpose: COPY.scratchPurpose });
  for (const body of COPY.scratchMsgs) {
    await admin('POST', `/api/v1/conversations/${scratch.conversation_id}/messages`, { body, idempotency_key: key() });
  }
  const finished = await admin('POST', '/api/v1/conversations', { project_id: 'prj_sensors', task_code: 'TMP-02', title: COPY.archTitle, purpose: COPY.archPurpose });
  await admin('POST', `/api/v1/conversations/${finished.conversation_id}/messages`, { body: COPY.archMsg, idempotency_key: key() });
  await admin('PUT', `/api/v1/conversations/${finished.conversation_id}`, { archived: true });

  // One proposal that waits for the operator, to show that view: for it, proposals are decided at the console.
  await admin('PUT', '/api/v1/settings', { agent_channels: false });
  await tool(clients.codex1, 'propose_conversation', { task_code: 'DATA-016', title: COPY.propTitle, goal: COPY.propGoal, member_session_ids: [sessions.claude] });

  // The demo's own two projects: nothing of this computer is read. What was left behind is only told, so that the page has something to show.
  await admin('POST', '/api/v1/places/policy', { policy: { imported: Array.from({ length: 64 }, (_, at) => ({ path: `drive:DRIVE/10_RAW/${at < 2 ? 'moved_away' : 'inputs'}/part_${String(at + 1).padStart(2, '0')}`, level: at % 3 === 0 ? 'final' : 'keep', note: 'input data' })), areas: [{ path: projectRoot, mode: 'write' }, { path: 'F:\\archive', mode: 'read' }], space: { 'D:': 80, 'F:': 200 }, programs: { idle: 'tell' }, old: { 'grok-tasks': { by: 'auto' } }, work_roots: ['D:\\work'], projects: [{ name: 'sensors', path: 'D:\\work\\sensors' }, { name: 'report', path: 'D:\\work\\report' }], read_too: [] } });
  // Working folders: one in use, one done, one overdue, one nobody claims, one that only the operator may let go.
  const folder = (fields) => admin('POST', '/api/v1/places/add', { store: 'local', ...fields, location_key: fields.location.replaceAll('\\', '/').toLowerCase() });
  const day = 86_400_000;
  const owner = { session_id: sessions.claude, name: 'claude' };
  const gb = (count) => Math.round(count * 1024 ** 3);
  await folder({ location: 'D:\\work\\sensors\\clean-v3', kind: 'work', state: 'open', project: 'sensors', purpose: COPY.goal.slice(0, 60), owner, bytes: gb(2.4), files: 812, expires_at: new Date(Date.now() + 9 * day).toISOString() });
  await folder({ location: 'D:\\work\\sensors\\clean-v3\\review', kind: 'work', state: 'open', project: 'sensors', owner: { session_id: sessions.codex1, name: 'codex' }, bytes: gb(0.2), files: 40 });
  await folder({ location: 'D:\\work\\report\\figures', kind: 'trial', state: 'open', project: 'report', owner, bytes: gb(5.1), files: 260, expires_at: new Date(Date.now() - 2 * day).toISOString() });
  // Over for a while: a folder here and a run on the supercomputer.
  await folder({ location: 'D:\\work\\sensors\\clean-v2', kind: 'work', state: 'closed', closed_at: new Date(Date.now() - 20 * day).toISOString(), project: 'sensors', purpose: 'clean-v2', owner, bytes: gb(1.8), files: 700 });
  await admin('POST', '/api/v1/places/add', { store: 'hpc', location: 'hpc:pi:/work/demo/agora/work/exec-demo-7', location_key: 'hpc:pi:/work/demo/agora/work/exec-demo-7', kind: 'trial', state: 'closed', closed_at: new Date(Date.now() - 12 * day).toISOString(), project: 'sensors', purpose: 'fit-july', owner, bytes: gb(3.4), files: 96, data: { run: 'exec-demo-7' } });
  await folder({ location: 'D:\\work\\report\\old-copy', kind: 'work', state: 'open', project: 'report', bytes: gb(11.7), files: 9120 });
  await folder({ location: 'D:\\data\\sensors-2025', kind: 'work', state: 'asking', transition: true, project: 'sensors', bytes: gb(48.3), files: 15200, data: { ask: { plan_id: 'pln_0000000000', by: 'claude', at: new Date().toISOString(), why: ['it was there before it was registered', '14 file(s), 1.2 GB, are only here'] } } });

  // More that waits for the operator, and two requests to change the settings.
  const waiting = [['sensors', 'runs\\sweep-0614', 21.4, 3120], ['sensors', 'runs\\sweep-0702', 14.9, 2208], ['report', 'drafts-before-review', 3.2, 410], ['report', 'figures-2025', 8.8, 690], ['', 'tmp-export', 0.9, 37]];
  for (const [project, name, size, files] of waiting) await folder({ location: `D:\\work\\${project === '' ? name : `${project}\\${name}`}`, kind: 'work', state: 'asking', transition: true, ...(project === '' ? {} : { project }), bytes: gb(size), files, data: { ask: { plan_id: 'pln_0000000000', by: 'codex', at: new Date().toISOString(), why: ['nobody is registered for it', 'its files lie nowhere else'] } } });
  await tool(clients.codex1, 'place', { op: 'config', args: { set: { days: { work: 30 } }, reason: lang === 'zh' ? '拟合要跑三周，14 天到期太早' : 'The fit runs for three weeks; 14 days are over too soon' } });
  await tool(clients.codex1, 'place', { op: 'config', args: { set: { rules: { root: 'warn' } }, reason: lang === 'zh' ? '需要在 D 盘根目录放一个共享入口' : 'A shared entry is needed in the root of D' } });

  for (const client of Object.values(clients)) {
    await client.close().catch(() => undefined);
  }
  await admin('PUT', '/api/v1/settings', { message_rate_per_minute: 60, message_rate_per_hour: 600 });
  console.log(`[OK] demo data created (lang=${lang}): DATA-014, lobby, direct thread, tasks, bot requests, and pending approvals`);
}

const state = await admin('GET', '/api/v1/bootstrap');
if (state.projects.length === 0) {
  await seed();
} else {
  console.log('[OK] demo data already present; run with --fresh to recreate it');
}
console.log(`[OK] open the console: ${coreUrl}/#token=${adminToken}`);
console.log(`[OK] stop it from another terminal with: node scripts/acm-admin.mjs stop --data-dir .data/demo --mcp-port ${mcpPort} --core-port ${corePort}`);

async function shutdown() {
  await fetch(`http://127.0.0.1:${mcpPort}/shutdown`, { method: 'POST', headers: { 'x-acm-admin-token': adminToken } }).catch(() => service.kill());
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
