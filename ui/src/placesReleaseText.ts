// Bilingual strings for the Release lists card on the Folders view.
// Sessions submit CSV release lists for protected intermediate data, and
// operators approve, exclude groups, start, pause, or stop execution here.

export interface ReleaseText {
  card: string;
  waitingCount: (n: number) => string;
  /** Accessible name for opening or collapsing one release list. */
  listOf: (by: string) => string;
  items: (n: string) => string;
  states: Record<'waiting' | 'approved' | 'halted' | 'clearing' | 'done' | 'refused' | 'withdrawn' | 'stopped' | 'expired', string>;
  approvedUntil: (date: string) => string;
  clearingShort: (done: string, of: string) => string;
  doneShort: (size: string, n: string) => string;
  removedSoFar: (size: string, n: string) => string;
  answer: (text: string) => string;
  earlier: (n: number) => string;
  earlierFold: string;
  // Summary facts displayed at the top of a release list.
  factSaid: string;
  factUnsaid: (n: string) => string;
  factBoth: (n: string) => string;
  factGuarded: (n: string) => string;
  factOutside: string;
  factRefused: (n: string) => string;
  // Groups and runs.
  groups: (n: number) => string;
  all: string;
  none: string;
  noPaper: string;
  noKind: string;
  pickGroup: (name: string) => string;
  pickRun: (name: string) => string;
  openGroup: (name: string) => string;
  openRun: (name: string) => string;
  runsOf: (name: string) => string;
  itemsOf: (name: string) => string;
  both: (n: string) => string;
  unsaid: (n: string) => string;
  leftOut: string;
  handled: (done: string, of: string) => string;
  what: string;
  stays: string;
  rebuild: string;
  evidence: string;
  more: (n: number) => string;
  showMore: (n: string) => string;
  shown: (n: string, all: string) => string;
  files: (n: string) => string;
  itemStates: Record<'kept' | 'removed' | 'gone' | 'stays' | 'refused', string>;
  guard: (note: string) => string;
  // Excluded and retained items.
  refusals: (n: string) => string;
  refusalsHint: string;
  stayed: (n: string) => string;
  stayedHint: string;
  // Footer controls for a pending list.
  picked: (n: string, size: string) => string;
  pickedNone: string;
  approve: string;
  reject: string;
  confirmApprove: string;
  confirmB2: (size: string) => string;
  confirmDrive: (size: string) => string;
  confirmJoin: string;
  confirmEnd: string;
  /** Separator between consecutive confirmation sentences. */
  gap: string;
  confirmKept: (n: string) => string;
  rejectWhy: string;
  confirmReject: string;
  // Approved, clearing, and completed states.
  approvedLine: (date: string) => string;
  approvedTold: string;
  start: string;
  /** Label for the slide-to-confirm removal track. */
  slideStart: string;
  goOn: string;
  undo: string;
  undoAsk: string;
  confirmUndo: string;
  halted: string;
  /** Halt explanations keyed by service error code. */
  halts: Record<string, string>;
  left: (n: string, size: string) => string;
  clearing: (done: string, of: string) => string;
  freed: (size: string) => string;
  clearingNote: string;
  stop: string;
  stopAsk: string;
  confirmStop: string;
  doneLine: (size: string, n: string) => string;
  doneGone: (n: string) => string;
  doneStays: (n: string) => string;
  doneKept: (n: string) => string;
  // Action feedback toasts.
  saidApproved: string;
  saidRejected: string;
  saidStarted: string;
  saidUndone: string;
  saidStopped: string;
  saidDone: (size: string, n: string) => string;
  // Request errors.
  readFailed: string;
  retry: string;
  faults: Record<string, string>;
  /** Item exclusion or retention explanations keyed by service reason code. */
  codes: Record<string, string>;
}

const en: ReleaseText = {
  card: 'Release lists',
  waitingCount: (n) => `${n} pending`,
  listOf: (by) => `Release list from ${by}`,
  items: (n) => `${n} ${n === '1' ? 'item' : 'items'}`,
  states: { waiting: 'Pending approval', approved: 'Approved', halted: 'Paused', clearing: 'Removing', done: 'Removed', refused: 'Rejected', withdrawn: 'Undone', stopped: 'Stopped', expired: 'Expired' },
  approvedUntil: (date) => `Approved until ${date}`,
  clearingShort: (done, of) => `Removing ${done} of ${of}`,
  doneShort: (size, n) => `Removed ${size} (${n} items)`,
  removedSoFar: (size, n) => `Removed ${size} so far (${n} items)`,
  answer: (text) => `Operator note: ${text}`,
  earlier: (n) => `${n} earlier ${n === 1 ? 'list' : 'lists'}`,
  earlierFold: 'Collapse earlier lists',
  factSaid: 'Every item lists its source copy or rebuild path',
  factUnsaid: (n) => `${n} items omit a source location`,
  factBoth: (n) => `${n} items target both B2 and Drive, removing copies from both stores at those paths`,
  factGuarded: (n) => `${n} items fall under keep-list folders; all unlisted paths stay protected`,
  factOutside: 'All unlisted paths stay protected',
  factRefused: (n) => `${n} additional items excluded on validation and kept protected`,
  groups: (n) => `${n} ${n === 1 ? 'group' : 'groups'}`,
  all: 'Select all',
  none: 'Clear selection',
  noPaper: 'Other',
  noKind: 'Uncategorized',
  pickGroup: (name) => `Select ${name}`,
  pickRun: (name) => `Select ${name}`,
  openGroup: (name) => `Runs in ${name}`,
  openRun: (name) => `Details for ${name}`,
  runsOf: (name) => `Runs in ${name}`,
  itemsOf: (name) => `Items in ${name}`,
  both: (n) => `${n} in both B2 and Drive`,
  unsaid: (n) => `${n} missing source location`,
  leftOut: 'Kept',
  handled: (done, of) => `Processed ${done} of ${of}`,
  what: 'Content',
  stays: 'Source copy',
  rebuild: 'Rebuild method',
  evidence: 'Evidence',
  more: (n) => `${n} additional ${n === 1 ? 'description' : 'descriptions'}`,
  showMore: (n) => `Show ${n} more`,
  shown: (n, all) => `${n} of ${all}`,
  files: (n) => `${n} ${n === '1' ? 'file' : 'files'}`,
  itemStates: { kept: 'Kept', removed: 'Removed', gone: 'Already absent', stays: 'Retained', refused: 'Excluded' },
  guard: (note) => `Keep list (${note})`,
  refusals: (n) => `${n} excluded items`,
  refusalsHint: 'Filtered out on submission and kept protected.',
  stayed: (n) => `${n} retained items`,
  stayedHint: 'Re-verified immediately prior to removal and kept in place.',
  picked: (n, size) => `${n} items selected (${size})`,
  pickedNone: '0 groups selected',
  approve: 'Approve',
  reject: 'Reject',
  confirmApprove: 'Confirm approval',
  confirmB2: (size) => `${size} on B2 deletes permanently`,
  confirmDrive: (size) => `${size} on Drive moves to Trash (30-day recovery)`,
  confirmJoin: '; ',
  confirmEnd: '.',
  gap: ' ',
  confirmKept: (n) => `${n} unselected items stay protected.`,
  rejectWhy: 'Rejection reason (optional)',
  confirmReject: 'Confirm rejection',
  approvedLine: (date) => `Approval valid until ${date}.`,
  approvedTold: 'The submitting window received notice and may initiate removal.',
  start: 'Start removal',
  slideStart: 'Slide to start removal',
  goOn: 'Resume removal',
  undo: 'Undo approval',
  undoAsk: 'Closes this release list and restores protection for all remaining items.',
  confirmUndo: 'Confirm undo',
  halted: 'Removal paused',
  halts: {
    EXPIRED: 'Approval expired.',
    OTHER_BUCKET: 'Active B2 bucket differs from the submitted list.',
    B2_FAILED: 'Some B2 deletions failed; resume to retry.',
    DRIVE_FAILED: 'Some Drive items failed to move to Trash; resume to retry.',
    NOT_LISTED: 'Cloud storage listing failed; resume to retry.',
    NOT_YET: 'Finished-work reference scan is running; resume in a few minutes.',
    REGISTER_UNREAD: 'Folder register exceeds single-read capacity.',
    NOT_WRITTEN: 'Failed to write cleanup log to local disk; free space and resume.',
    NOT_SET_UP: 'Target cloud storage is unconfigured in Settings.',
    SETUP_INCOMPLETE: 'Target cloud storage is unconfigured in Settings.',
  },
  left: (n, size) => `${n} items remaining (${size})`,
  clearing: (done, of) => `Removing ${done} of ${of}`,
  freed: (size) => `${size} freed`,
  clearingNote: 'Runs in the background while the console stays responsive.',
  stop: 'Stop',
  stopAsk: 'Completed deletions stay removed; remaining items return to protected status.',
  confirmStop: 'Confirm stop',
  doneLine: (size, n) => `Removed ${size} (${n} items)`,
  doneGone: (n) => `${n} already absent`,
  doneStays: (n) => `${n} retained`,
  doneKept: (n) => `${n} excluded by operator`,
  saidApproved: 'Release list approved',
  saidRejected: 'Release list rejected',
  saidStarted: 'Removal started',
  saidUndone: 'Approval reverted',
  saidStopped: 'Removal stopped',
  saidDone: (size, n) => `Release list completed (${size}, ${n} items)`,
  readFailed: 'Failed to load release list.',
  retry: 'Reload',
  faults: {
    SETTLED: 'List state changed concurrently; reloaded with current status below.',
    EXPIRED: 'Approval expired; resubmit from the requesting window.',
    NOT_FOUND: 'Release list no longer exists.',
    NOT_YET: 'Finished-work reference scan is running; retry in a few minutes.',
    REGISTER_UNREAD: 'Folder register exceeds single-read capacity; action aborted.',
    INVALID_ARGUMENT: 'Invalid selection; reload the list and reselect.',
  },
  codes: {
    sealed: 'Sealed dataset',
    marked: 'Kept by operator',
    protected: 'Protected by operator or built-in rule',
    holds: 'Contains protected or retained items',
    registered: 'Contains a registered folder requiring its own plan',
    kept: 'Inside a kept folder',
    finished: 'Inside registered final results',
    named: 'Referenced by finished work',
    store: 'Unsupported storage target',
    path: 'Invalid path syntax',
    shallow: 'Fewer than two levels below cloud top folder',
    bytes: 'Missing size or file count in CSV',
    waits: 'Deferred by wait_for column',
    twice: 'Duplicate entry in list',
    busy: 'Active job or lock present',
    relied: 'Backup copy relied on by another removal',
    size: 'Size or file count differs from submitted list',
    form: 'File/folder type mismatch against live store',
    newer: 'Modified after list creation',
    two: 'Duplicate name exists on Drive path',
    others: 'Inside an active folder owned by another window',
    unread: 'Upload timestamp unavailable from B2',
    other: 'Other hold reason',
  },
};

const zh: ReleaseText = {
  card: '清单放行',
  waitingCount: (n) => `${n} 份待审批`,
  listOf: (by) => `${by} 提交的清单`,
  items: (n) => `${n} 项`,
  states: { waiting: '待审批', approved: '已批准', halted: '已暂停', clearing: '清理中', done: '已清除', refused: '已驳回', withdrawn: '已撤回', stopped: '已停止', expired: '批准已过期' },
  approvedUntil: (date) => `已批准，有效至 ${date}`,
  clearingShort: (done, of) => `清理中 ${done} / ${of}`,
  doneShort: (size, n) => `已清除 ${size}（${n} 项）`,
  removedSoFar: (size, n) => `此前已清除 ${size}（${n} 项）`,
  answer: (text) => `操作员备注（${text}）`,
  earlier: (n) => `历史清单（${n} 份）`,
  earlierFold: '收起历史清单',
  factSaid: '所有条目均已注明原件位置或重建方式',
  factUnsaid: (n) => `${n} 项未填写原件位置`,
  factBoth: (n) => `${n} 项将同时从 B2 与 Drive 清除，两处对应路径均清空`,
  factGuarded: (n) => `${n} 项位于保留清单保护目录内，清单外路径保持受保护状态`,
  factOutside: '清单外路径保持受保护状态',
  factRefused: (n) => `另有 ${n} 项校验未通过，保持受保护状态`,
  groups: (n) => `${n} 组`,
  all: '全选',
  none: '取消全选',
  noPaper: '其他',
  noKind: '未分类',
  pickGroup: (name) => `放行 ${name}`,
  pickRun: (name) => `放行 ${name}`,
  openGroup: (name) => `${name} 的运行列表`,
  openRun: (name) => `${name} 的说明`,
  runsOf: (name) => `${name} 的运行列表`,
  itemsOf: (name) => `${name} 的条目`,
  both: (n) => `${n} 项双端清除`,
  unsaid: (n) => `${n} 项未填原件位置`,
  leftOut: '已保留',
  handled: (done, of) => `已处理 ${done} / ${of}`,
  what: '内容说明',
  stays: '原件位置',
  rebuild: '重建方式',
  evidence: '核对依据',
  more: (n) => `另有 ${n} 种说明`,
  showMore: (n) => `再加载 ${n} 项`,
  shown: (n, all) => `${n} / ${all}`,
  files: (n) => `${n} 个文件`,
  itemStates: { kept: '已保留', removed: '已清除', gone: '此前已不存在', stays: '保留原位', refused: '未列入' },
  guard: (note) => `保留清单（${note}）`,
  refusals: (n) => `未列入 ${n} 项`,
  refusalsHint: '提交校验阶段已自动过滤，保持受保护状态。',
  stayed: (n) => `保留 ${n} 项`,
  stayedHint: '清理前逐项复核触发保护条件，已留在原位。',
  picked: (n, size) => `已选 ${n} 项（${size}）`,
  pickedNone: '未选择分组',
  approve: '批准',
  reject: '驳回',
  confirmApprove: '确认批准',
  confirmB2: (size) => `B2 永久删除 ${size}`,
  confirmDrive: (size) => `Drive 移入回收站 ${size}（30 天内可恢复）`,
  confirmJoin: '，',
  confirmEnd: '。',
  gap: '',
  confirmKept: (n) => `未勾选的 ${n} 项继续保持保护。`,
  rejectWhy: '驳回理由（可选）',
  confirmReject: '确认驳回',
  approvedLine: (date) => `批准有效至 ${date}。`,
  approvedTold: '已通知提交窗口，操作员或提交窗口均可启动清理。',
  start: '开始清理',
  slideStart: '滑动以开始清理',
  goOn: '继续清理',
  undo: '撤回批准',
  undoAsk: '立即关闭该清单，所有尚未清除的条目恢复保护。',
  confirmUndo: '确认撤回',
  halted: '清理已暂停',
  halts: {
    EXPIRED: '批准已过期。',
    OTHER_BUCKET: '当前配置的 B2 存储桶与清单不一致。',
    B2_FAILED: '部分 B2 文件删除失败，点击继续清理可重试。',
    DRIVE_FAILED: '部分 Drive 条目移入回收站失败，点击继续清理可重试。',
    NOT_LISTED: '云存储目录读取失败，点击继续清理可重试。',
    NOT_YET: '正在构建最终成果引用索引，请几分钟后继续。',
    REGISTER_UNREAD: '目录登记表条目超出单次读取上限。',
    NOT_WRITTEN: '清理记录写入本机磁盘失败，请检查剩余空间后继续。',
    NOT_SET_UP: '目标云存储尚未在设置中配置。',
    SETUP_INCOMPLETE: '目标云存储尚未在设置中配置。',
  },
  left: (n, size) => `剩余 ${n} 项（${size}）`,
  clearing: (done, of) => `正在清理 ${done} / ${of}`,
  freed: (size) => `已释放 ${size}`,
  clearingNote: '任务在后台执行，页面可正常浏览。',
  stop: '停止',
  stopAsk: '已删除条目维持现状，其余未删条目立即恢复保护。',
  confirmStop: '确认停止',
  doneLine: (size, n) => `已清除 ${size}（${n} 项）`,
  doneGone: (n) => `${n} 项此前已不存在`,
  doneStays: (n) => `${n} 项保留原位`,
  doneKept: (n) => `${n} 项已由操作员保留`,
  saidApproved: '已批准清单',
  saidRejected: '已驳回清单',
  saidStarted: '已启动清理',
  saidUndone: '已撤回批准',
  saidStopped: '已停止清理',
  saidDone: (size, n) => `清单清理完成，共清除 ${size}（${n} 项）`,
  readFailed: '清单加载失败。',
  retry: '重新加载',
  faults: {
    SETTLED: '清单状态已并发更新，已重新加载最新状态。',
    EXPIRED: '批准已过期，请由提交窗口重新发起清单。',
    NOT_FOUND: '清单已不存在。',
    NOT_YET: '正在构建最终成果引用索引，请几分钟后重试。',
    REGISTER_UNREAD: '目录登记表条目超出单次读取上限，已中止操作。',
    INVALID_ARGUMENT: '所选分组无效，请刷新清单后重新选择。',
  },
  codes: {
    sealed: '属于封存数据',
    marked: '操作员已标记保留',
    protected: '命中自定义或内置保护规则',
    holds: '内部包含受保护或保留条目',
    registered: '内部包含已登记目录，须按独立计划清理',
    kept: '位于保留目录内',
    finished: '位于已登记的最终成果目录内',
    named: '被最终成果引用',
    store: '目标存储不受支持',
    path: '路径格式无效',
    shallow: '路径距云端顶层不足两级',
    bytes: 'CSV 缺少体积或文件数字段',
    waits: '受 wait_for 列标记暂缓',
    twice: '清单中存在重复路径',
    busy: '存在活跃作业或占用锁',
    relied: '作为其他清理任务的备份依据需保留',
    size: '实时体积或文件数与清单基线不符',
    form: '清单类型与实际文件或目录类型不符',
    newer: '清单生成后发生新写入',
    two: 'Drive 目标路径存在同名条目',
    others: '位于其他窗口活跃目录内',
    unread: 'B2 未返回上传时间',
    other: '其他保留原因',
  },
};

export const releaseText: Record<'en' | 'zh-CN', ReleaseText> = { en, 'zh-CN': zh };

/** Reason codes whose server message carries an extra concrete fact (place ID, file path, or size). */
const WITH_FACT = new Set(['marked', 'protected', 'holds', 'registered', 'kept', 'finished', 'named', 'store', 'path', 'waits', 'twice', 'busy', 'relied', 'size', 'others']);

/** Reason codes whose full server message should display intact (for example two sizes or a folder and owner). */
const WHOLE = new Set(['registered', 'kept', 'finished', 'relied', 'size', 'others']);

/** Maps a service reason code and raw message to a localized label plus optional factual detail. */
export function reasonOf(code: string | undefined, why: string | null | undefined, s: ReleaseText): { text: string; fact: string | null } {
  const known = code === undefined ? undefined : s.codes[code];
  const said = (why ?? '').trim();
  if (known === undefined || code === 'other') return { text: said === '' ? s.codes.other : said, fact: null };
  if (said === '' || !WITH_FACT.has(code!)) return { text: known, fact: null };
  // Extract the concrete fact after the first colon unless the whole sentence carries multiple values.
  const at = WHOLE.has(code!) ? -1 : said.indexOf(': ');
  return { text: known, fact: at === -1 ? said : said.slice(at + 2) };
}
