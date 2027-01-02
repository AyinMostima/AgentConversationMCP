// What the page of folders draws besides its lists of places: who writes where, what takes the
// room, what is left to tidy, and the settings. Nothing here removes anything.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, type PlaceActivity, type PlaceFolder, type PlaceTodo, type PlaceWriter, type PlacesState } from './api';
import { useConsole } from './App';
import { ActionButton, Icon, MoreButton, Pill, ProviderMark, Segmented, Switch, clientDisplayName, formatFullTime, formatTime } from './format';
import { useI18n } from './i18n';
import { Check, Fold, FoldCard, ScrollArea, Slider, gbText, tail } from './PlacesKit';
import { FolderLook, Following } from './PlacesFollow';
import { KeepList, SettingsLog } from './PlacesConfig';

export { Fold, gbText, tail };
const PROVIDER: Record<string, string> = { claude: 'anthropic', codex: 'openai', antigravity: 'google', 'grok-build': 'xai-build' };
const two = (value: number) => String(value).padStart(2, '0');
const hourKey = (at: Date) => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}`;
const dayKey = (at: Date) => hourKey(at).slice(0, 10);

/** How busy a window was, a cell for each hour of a day or each six hours of a week. */
function Strip({ series, hours }: { series: Record<string, number>; hours: number }) {
  const { t } = useI18n();
  const s = t.places;
  const cells = useMemo(() => {
    const step = hours <= 24 ? 1 : 6;
    const count = Math.ceil(hours / step);
    const now = Date.now();
    return Array.from({ length: count }, (_, index) => {
      const start = now - (count - index) * step * 3_600_000 + 3_600_000;
      let sum = 0;
      for (let hour = 0; hour < step; hour += 1) sum += series[hourKey(new Date(start + hour * 3_600_000))] ?? 0;
      return { at: new Date(start), sum };
    });
  }, [series, hours]);
  const top = Math.max(1, ...cells.map((one) => one.sum));
  const busy = cells.filter((one) => one.sum > 0).length;
  return (
    <span className="who-strip" role="img" aria-label={s.stripAria(busy, cells.length)}>
      {cells.map((one) => <i key={one.at.getTime()} title={`${formatTime(one.at.toISOString(), t.dateLocale)} · ${s.calls(one.sum)}`} className={one.sum === 0 ? 'is-none' : undefined} style={one.sum === 0 ? undefined : { opacity: 0.28 + 0.72 * Math.sqrt(one.sum / top) }} />)}
    </span>
  );
}

const IS_TONE: Record<string, string> = { own: 'ok', other: 'warn', outside: 'warn', before: 'muted', project: 'muted', temp: 'muted', home: 'muted', cloud: 'info' };

/** One folder somebody wrote in: whose it is, what was done in it and with what. */
function FolderLine({ folder, mcpUrl, hours }: { folder: PlaceFolder; mcpUrl: string; hours: number }) {
  const { t } = useI18n();
  const s = t.places;
  const [open, setOpen] = useState(false);
  const did = [folder.writes + folder.makes > 0 ? s.wrote(folder.writes + folder.makes) : null, folder.removes > 0 ? s.removedIn(folder.removes) : null, folder.moves > 0 ? s.movedIn(folder.moves) : null, folder.runs > 0 ? s.builtIn(folder.runs) : null, folder.minutes > 0 ? s.ranFor(t.running.duration(folder.minutes * 60)) : null].filter(Boolean).join(' · ');
  return (
    <li className={`who-folder-row ${open ? 'is-open' : ''}`}>
      <div className="who-folder">
        <Pill tone={IS_TONE[folder.is] ?? 'muted'}>{folder.is === 'other' ? s.othersOf(folder.owner ?? s.nobody) : s.standing[folder.is] ?? folder.is}</Pill>
        <span className="who-folder-path"><b className="mono" title={folder.path}>{tail(folder.path)}</b><small>{[did, folder.via.slice(0, 4).join(', ')].filter(Boolean).join(' · ')}</small></span>
        <time title={formatFullTime(folder.last, t.dateLocale)}>{formatTime(folder.last, t.dateLocale)}</time>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.folders.lookAt(folder.path)} />
      </div>
      <Fold open={open}><FolderLook mcpUrl={mcpUrl} path={folder.path} hours={hours} /></Fold>
    </li>
  );
}

function WhoLine({ one, hours, mcpUrl }: { one: PlaceWriter; hours: number; mcpUrl: string }) {
  const { t } = useI18n();
  const s = t.places;
  const [open, setOpen] = useState(false);
  const name = one.window ?? (one.session === null ? clientDisplayName(one.client) : `${clientDisplayName(one.client)} ${one.session.slice(0, 8)}`);
  return (
    <li className={`place-row ${open ? 'is-open' : ''}`}>
      <div className="place-line who-line">
        <ProviderMark provider={PROVIDER[one.client] ?? null} size="sm" />
        <span className="place-name">
          <b title={one.session ?? undefined}>{name}</b>
          <small>{[s.inFolders(one.folders.length + one.more), one.subs > 0 ? s.withSubs(one.subs) : null, one.others > 0 ? s.inOthers(one.others) : null, one.outside > 0 ? s.inLoose(one.outside) : null].filter(Boolean).join(' · ')}</small>
        </span>
        <Strip series={one.series} hours={hours} />
        <span className="place-size">{s.calls(one.writes + one.makes + one.removes + one.moves + one.runs)}<small>{formatTime(one.last, t.dateLocale)}</small></span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={s.foldersOf(name)} />
      </div>
      <Fold open={open}><ul className="who-folders">{one.folders.map((folder) => <FolderLine key={folder.path} folder={folder} mcpUrl={mcpUrl} hours={hours} />)}{one.more > 0 && <li className="cloud-fold-note">{s.andMore(one.more)}</li>}</ul></Fold>
    </li>
  );
}

const JOB_TONE: Record<string, string> = { running: 'ok', done: 'muted', failed: 'danger', lost: 'warn' };
type Tab = 'who' | 'running' | 'jobs' | 'tasks';

/** Who writes where: windows and their workers, programs at work now, jobs in the cloud, and what is scheduled. */
export function Activity({ mcpUrl }: { mcpUrl: string }) {
  const { api } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [hours, setHours] = useState<'24' | '168'>('24');
  const [tab, setTab] = useState<Tab>('who');
  const [found, setFound] = useState<PlaceActivity | null | 'failed'>(null);
  useEffect(() => {
    let live = true;
    const load = () => api.placesActivity(mcpUrl, Number(hours)).then((next) => { if (live) setFound(next); }, () => { if (live) setFound((old) => (old === null ? 'failed' : old)); });
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl, hours]);
  const data = found === null || found === 'failed' ? null : found;
  const count = (n: number | undefined) => (n === undefined || n === 0 ? null : <span className="segmented-count">{n}</span>);
  const tabs: { id: Tab; label: ReactNode }[] = [
    { id: 'who', label: <>{s.tabWho}{count(data?.who.length)}</> }, { id: 'running', label: <>{s.tabRunning}{count(data?.running.length)}</> },
    { id: 'jobs', label: <>{s.tabJobs}{count(data?.jobs.filter((one) => one.state === 'running').length)}</> }, { id: 'tasks', label: <>{s.tabTasks}{count(data?.tasks.length)}</> },
  ];
  const empty = (text: string) => <p className="cloud-empty">{text}</p>;
  return (
    <FoldCard id="activity" name={s.activity} tools={<Segmented size="sm" label={s.span} value={hours} onChange={setHours} options={[{ id: '24', label: s.day }, { id: '168', label: s.week }]} />}>
      <div className="who-tabs"><Segmented size="sm" label={s.activity} value={tab} onChange={setTab} options={tabs} /></div>
      <Following />
      {found === null ? empty(t.console.loading) : data === null ? empty(s.readFailed) : tab === 'who' ? (
        data.who.length === 0 ? empty(s.noWriters) : <ScrollArea key={tab} label={s.activity}><ul className="place-rows">{data.who.map((one) => <WhoLine key={one.id} one={one} hours={data.hours} mcpUrl={mcpUrl} />)}</ul></ScrollArea>
      ) : tab === 'running' ? (
        data.running.length === 0 ? empty(s.noRunning) : (
          <ScrollArea key={tab} label={s.activity}><ul className="place-rows">{data.running.map((one) => (
            <li className="place-row" key={one.pid}><div className="place-line who-line">
              <ProviderMark provider={PROVIDER[one.app] ?? null} size="sm" />
              <span className="place-name"><b className="mono" title={one.path}>{tail(one.path)}</b><small>{[clientDisplayName(one.app), one.window ?? one.opener, `PID ${one.pid}`].filter(Boolean).join(' · ')}</small></span>
              <span className="place-state"><Pill tone={IS_TONE[one.is] ?? 'muted'}>{s.standing[one.is === 'own' ? 'own' : one.is] ?? one.is}</Pill></span>
              <span className="place-size">{one.started_at === null ? '—' : t.running.duration(Math.max(0, Math.round((Date.now() - Date.parse(one.started_at)) / 1000)))}</span>
            </div></li>
          ))}</ul></ScrollArea>
        )
      ) : tab === 'jobs' ? (
        data.jobs.length === 0 ? empty(s.noJobs) : (
          <ScrollArea key={tab} label={s.activity}><ul className="place-rows">{data.jobs.map((one) => (
            <li className="place-row" key={one.run}><div className="place-line who-line is-job">
              <span className="place-name"><b title={one.run}>{one.name}</b><small>{[one.target, one.owner].filter(Boolean).join(' · ')}</small></span>
              <span className="who-job-paths mono"><span title={one.dir}>{one.removed ? <s>{tail(one.dir)}</s> : tail(one.dir)}</span>{one.results !== null && <span title={one.kept_at ?? one.results}>→ {tail(one.kept_at ?? one.results)}</span>}</span>
              <span className="place-state"><Pill tone={one.exit !== null && one.exit !== 0 ? 'danger' : JOB_TONE[one.state] ?? 'muted'}>{one.removed ? s.cleared : s.jobStates[one.state] ?? one.state}</Pill></span>
              <span className="place-size"><small>{formatTime(one.ended_at ?? one.started_at, t.dateLocale)}</small></span>
            </div></li>
          ))}</ul></ScrollArea>
        )
      ) : data.tasks.length === 0 ? empty(s.noTasks) : (
        <ScrollArea key={tab} label={s.activity}><ul className="place-rows">{data.tasks.map((one) => (
          <li className="place-row" key={one.name}><div className="place-line who-line"><Icon name="clock" size={15} /><span className="place-name"><b title={one.name}>{one.name}</b><small className="mono" title={one.paths.join('\n')}>{one.paths.map(tail).join(' · ')}</small></span></div></li>
        ))}</ul></ScrollArea>
      )}
    </FoldCard>
  );
}

const KINDS = ['work', 'worktree', 'trial', 'backup', 'cache', 'env', 'support', 'final'];
/** What takes the room: each project as one bar, split by what its folders are; the drives above with their free room. */
export function Room({ state }: { state: PlacesState }) {
  const { t } = useI18n();
  const s = t.places;
  const [where, setWhere] = useState<'local' | 'cloud'>('local');
  const rows = state.usage.filter((one) => (one.store === 'local') === (where === 'local'));
  const grouped = new Map<string, typeof rows>();
  for (const one of rows) grouped.set(one.project, [...(grouped.get(one.project) ?? []), one]);
  const projects = [...grouped].map(([project, list]) => ({ project, list: list.filter((one) => one.gb > 0).sort((left, right) => KINDS.indexOf(left.kind) - KINDS.indexOf(right.kind)), gb: list.reduce((sum, one) => sum + one.gb, 0), places: list.reduce((sum, one) => sum + one.places, 0) })).sort((left, right) => right.gb - left.gb).slice(0, 8);
  const top = Math.max(0.01, ...projects.map((one) => one.gb));
  const kinds = KINDS.filter((kind) => projects.some((one) => one.list.some((each) => each.kind === kind)));
  return (
    <FoldCard id="room" name={s.room} tools={<Segmented size="sm" label={s.room} value={where} onChange={setWhere} options={[{ id: 'local', label: s.here }, { id: 'cloud', label: s.cloud }]} />}>
      {projects.length === 0 ? <p className="cloud-empty">{s.noRoom}</p> : (
        <div className="room-chart">
          <ul>{projects.map((one) => (
            <li key={one.project}>
              <span className="room-name" title={one.project}>{one.project === '' ? s.noProject : one.project}</span>
              <span className="room-bar is-stack" role="img" aria-label={`${one.project}: ${one.list.map((each) => `${s.kinds[each.kind] ?? each.kind} ${gbText(each.gb)}`).join(', ')}`}><span style={{ width: `${(one.gb / top) * 100}%` }}>{one.list.map((each) => <i key={`${each.store}${each.kind}`} className={`kind-${each.kind}`} style={{ flexGrow: each.gb }} title={`${s.kinds[each.kind] ?? each.kind}${each.store === 'local' ? '' : ` · ${each.store}`}: ${gbText(each.gb)}, ${s.folders(each.places)}`} />)}</span></span>
              <span className="room-gb">{gbText(one.gb)}</span>
            </li>
          ))}</ul>
          <p className="room-key">{kinds.map((kind) => <span key={kind}><i className={`kind-${kind}`} />{s.kinds[kind] ?? kind}</span>)}</p>
        </div>
      )}
    </FoldCard>
  );
}

const WHY_ORDER = ['copy', 'temp', 'unregistered', 'outside', 'nobody', 'due', 'closed', 'idle'];
/** What was made or left behind and is for somebody to look at again; it stays until somebody does. */
export function Todo({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: () => Promise<unknown> }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [why, setWhy] = useState<string | null>(null);
  const [aside, setAside] = useState(false);
  const [found, setFound] = useState<PlaceTodo | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    api.placesTodo(mcpUrl, aside).then((next) => live && setFound(next), () => live && setFound({ items: [], more: 0, ignored: 0 }));
    return () => { live = false; };
  }, [api, mcpUrl, aside, state]);
  const items = found?.items ?? [];
  const shown = why === null ? items : items.filter((one) => one.why === why);
  const reasons = WHY_ORDER.filter((each) => items.some((one) => one.why === each));
  const save = async () => {
    const got = await run(() => api.placesRecord(mcpUrl, 90));
    if (got === undefined) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([got.csv], { type: 'text/csv;charset=utf-8' }));
    link.download = `agora-folders-${dayKey(new Date())}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  };
  const put = async (keys: string[]) => { if (await run(() => api.placesTodoMark(mcpUrl, { keys, act: aside ? 'restore' : 'ignore' })) !== undefined) { setPicked([]); await onState(); } };
  const chosen = shown.filter((one) => picked.includes(one.key));
  const every = shown.length > 0 && chosen.length === shown.length;
  return (
    <FoldCard id="todo" name={s.todo} pill={items.length > 0 && !aside ? <Pill tone="muted">{s.folders(items.length + (found?.more ?? 0))}</Pill> : undefined}
      tools={<>{((found?.ignored ?? 0) > 0 || aside) && <label className="cloud-switch place-switch">{s.showIgnored(found?.ignored ?? 0)}<Switch checked={aside} label={s.showIgnored(found?.ignored ?? 0)} onChange={setAside} /></label>}<ActionButton className="btn btn-sm" title={s.exportHint} onAction={save}>{s.export}</ActionButton></>}>
      {found === null ? <p className="cloud-empty">{t.console.loading}</p> : items.length === 0 ? <p className="cloud-empty place-clear"><Icon name="check" size={14} />{s.nothingTodo}</p> : (
        <>
          {reasons.length > 1 && <div className="todo-why" role="group" aria-label={s.todo}>{[null, ...reasons].map((each) => <button key={each ?? ''} type="button" className={`cloud-fold-chip ${why === each ? 'is-open' : ''}`} aria-pressed={why === each} onClick={() => setWhy(each)}>{each === null ? s.allWhy : s.whys[each] ?? each}<span className="cloud-fold-count">{each === null ? items.length : items.filter((one) => one.why === each).length}</span></button>)}</div>}
          {shown.length > 1 && (
            <div className="place-bar is-quiet" role="toolbar" aria-label={s.todo}>
              <label className="place-bar-all">
                <Check checked={every} mixed={chosen.length > 0 && !every} label={every ? s.pickNone : s.pickAll(shown.length)} onChange={(on) => setPicked(on ? shown.map((one) => one.key) : [])} />
                <span>{chosen.length > 0 ? s.picked(chosen.length, gbText(chosen.reduce((sum, one) => sum + (one.gb ?? 0), 0))) : s.pickAll(shown.length)}</span>
              </label>
              {chosen.length > 0 && <ActionButton className="btn btn-sm bar-act" onAction={() => put(chosen.map((one) => one.key))}>{aside ? t.folders.restoreThese(chosen.length) : t.folders.ignoreThese(chosen.length)}</ActionButton>}
            </div>
          )}
          <ScrollArea label={s.todo}><ul className="place-rows">
            {shown.map((one) => (
              <li className="place-row" key={one.key}><div className="place-line who-line todo-line has-check">
                <Check checked={picked.includes(one.key)} label={s.pick(one.path)} onChange={(on) => setPicked((now) => (on ? [...now, one.key] : now.filter((key) => key !== one.key)))} />
                <span className="place-name"><b className="mono" title={one.path}>{tail(one.path)}</b><small>{[one.who ?? (one.client === null ? s.nobody : clientDisplayName(one.client)), one.via, s.lastAt(formatTime(one.last, t.dateLocale))].filter(Boolean).join(' · ')}</small></span>
                <span className="place-size">{gbText(one.gb)}<small>{one.files === null ? s.notMeasured : t.b2.files(one.files.toLocaleString(t.dateLocale))}</small></span>
                <span className="place-state"><Pill tone={['copy', 'nobody', 'due'].includes(one.why) ? 'warn' : 'muted'}>{s.whys[one.why] ?? one.why}</Pill></span>
                <button type="button" className="btn btn-sm btn-quiet" title={aside ? undefined : s.ignoreHint} onClick={() => void put([one.key])}>{aside ? s.restore : s.ignore}</button>
              </div></li>
            ))}
          </ul></ScrollArea>
        </>
      )}
    </FoldCard>
  );
}

const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
const LIMIT_KINDS = ['work', 'worktree', 'trial', 'backup', 'cache', 'task', 'env'];
export type SetTab = 'days' | 'limits' | 'places' | 'guard' | 'tell' | 'who';
const SET_TABS: SetTab[] = ['days', 'limits', 'places', 'guard', 'tell', 'who'];
/** Where the sliders stop: the values people choose, closer together where they are small. */
const DAY_STEPS = [1, 2, 3, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 180, 365];
const GB_STEPS = [0, 5, 10, 20, 30, 50, 80, 100, 150, 200, 300, 500];
const PERCENT_STEPS = [50, 60, 70, 75, 80, 85, 90, 95, 100];
const HOUR_STEPS = [0, 1, 2, 3, 6, 12, 24, 48, 72];
const bad = (value: string) => value.trim() === '' || !Number.isFinite(Number(value)) || Number(value) < 0;

/** Every setting in one form, a part at a time; only what was changed is sent. */
export function PlaceSettings({ state, mcpUrl, onState, tab, onTab }: { state: PlacesState; mcpUrl: string; onState: (next: PlacesState) => void; tab: SetTab; onTab: (next: SetTab) => void }) {
  const { api, run, notify } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const { policy, defaults } = state;
  const start = {
    days: Object.fromEntries(LIMIT_KINDS.map((kind) => [kind, String(policy.days[kind] ?? '')])) as Record<string, string>,
    space: Object.fromEntries(Object.entries(policy.space).map(([name, value]) => [name, String(value)])) as Record<string, string>,
    bigGb: String(Math.round((policy.big.bytes / 1024 ** 3) * 100) / 100), bigFiles: String(policy.big.files), quiet: String(policy.quiet_hours), records: String(policy.keep_records), tell: policy.tell ?? '',
    classes: policy.cloud_classes ?? '', roots: policy.work_roots.join('\n'), projects: policy.projects.map((one) => `${one.name} = ${one.path}`).join('\n'), guarded: policy.protected.map((one) => one.path).join('\n'), readToo: policy.read_too.join('\n'), tops: policy.cloud_tops.join('\n'),
  };
  const [form, setForm] = useState(start);
  const [classesWrong, setClassesWrong] = useState<string | null>(null);
  // What was saved is what stands: the form starts again from it, in the part it was left in.
  const saved = JSON.stringify(policy);
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) { setSeen(saved); setForm(start); }
  const set = (part: Partial<typeof start>) => setForm((old) => ({ ...old, ...part }));
  const numbers = [...Object.values(form.days), ...Object.values(form.space), form.bigGb, form.bigFiles, form.quiet, form.records];
  const projects = lines(form.projects).map((line) => { const at = line.indexOf('='); return at < 1 ? undefined : { name: line.slice(0, at).trim(), path: line.slice(at + 1).trim() }; });
  const projectsWrong = projects.some((one) => one === undefined || one.path === '');
  const rootsWrong = lines(form.roots).length === 0;
  const wrong = numbers.some(bad) || projectsWrong || rootsWrong;
  const changed = JSON.stringify(form) !== JSON.stringify(start);
  const same = (...names: (keyof typeof start)[]) => names.every((name) => JSON.stringify(form[name]) === JSON.stringify(start[name]));
  const touched: Record<SetTab, boolean> = { days: !same('days'), limits: !same('space', 'bigGb', 'bigFiles', 'quiet', 'records'), places: !same('roots', 'projects', 'readToo', 'tops', 'classes'), guard: !same('guarded'), tell: !same('tell'), who: false };
  const names: Record<SetTab, string> = { days: s.setDays, limits: s.setLimits, places: s.setPlaces, guard: s.setGuard, tell: s.setTell, who: t.folders.setWho };
  const save = async () => {
    const was = new Map(policy.protected.map((one) => [one.path, one]));
    const numbersOf = (group: Record<string, string>) => Object.fromEntries(Object.entries(group).map(([name, value]) => [name, Number(value)]));
    const body: Record<string, unknown> = {};
    const put = (name: string, part: unknown, old: unknown) => { if (JSON.stringify(part) !== JSON.stringify(old)) body[name] = part; };
    if (JSON.stringify(form.days) !== JSON.stringify(start.days)) body.days = numbersOf(form.days);
    if (JSON.stringify(form.space) !== JSON.stringify(start.space)) body.space = numbersOf(form.space);
    if (form.bigGb !== start.bigGb || form.bigFiles !== start.bigFiles) body.big = { bytes: Math.round(Number(form.bigGb) * 1024 ** 3), files: Number(form.bigFiles) };
    put('quiet_hours', Number(form.quiet), policy.quiet_hours); put('keep_records', Number(form.records), policy.keep_records); put('tell', form.tell.trim(), policy.tell ?? '');
    put('work_roots', lines(form.roots), policy.work_roots); put('projects', projects, policy.projects); put('read_too', lines(form.readToo), policy.read_too); put('cloud_tops', lines(form.tops), policy.cloud_tops);
    if (form.guarded !== start.guarded) body.protected = lines(form.guarded).map((path) => was.get(path) ?? { path, level: 'all', note: 'added in the console' });
    if (form.classes.trim() !== start.classes) body.cloud_classes = form.classes.trim() === '' ? null : form.classes.trim();
    setClassesWrong(null);
    // A list that cannot be read is said beside its field, not in passing.
    const next = await run(() => api.placesPolicy(mcpUrl, body).catch((error: unknown) => {
      if (body.cloud_classes === undefined || !(error instanceof ApiError) || error.status !== 400) throw error;
      setClassesWrong(error.message);
      onTab('places');
      return null;
    }));
    if (next === null) return;
    if (next !== undefined) { notify('ok', s.saved); onState(next); }
  };
  const figure = (label: string, value: string, onChange: (next: string) => void, unit: string, usual?: number, note?: string, steps?: number[]) => (
    <div className={`set-figure ${steps === undefined ? '' : 'has-slider'}`} key={label} title={usual === undefined ? note : [note, s.usual(usual)].filter(Boolean).join(' · ')}>
      <span>{label}</span>
      {steps !== undefined && <Slider label={label} steps={steps} value={bad(value) ? steps[0] : Number(value)} text={`${value} ${unit}`} onChange={(next) => onChange(String(next))} />}
      <label className="set-input"><input inputMode="decimal" value={value} aria-label={label} aria-invalid={bad(value) || undefined} onChange={(event) => onChange(event.target.value)} /><em>{unit}</em></label>
    </div>
  );
  // A text area is as tall as what it holds, with one line to write the next in.
  const area = (label: string, hint: string, value: string, onChange: (next: string) => void, isWrong = false) => <label className="field"><span>{label}</span><textarea rows={Math.min(10, value.split('\n').length + 1)} spellCheck={false} value={value} aria-invalid={isWrong || undefined} onChange={(event) => onChange(event.target.value)} /><small>{hint}</small></label>;
  return (
    <div className="form place-paths place-settings">
      <div className="set-tabs"><Segmented size="sm" label={s.settings} value={tab} onChange={onTab} options={SET_TABS.map((id) => ({ id, label: <>{s.setTabs[id]}{touched[id] && <i className="set-dot" aria-hidden="true" />}</> }))} /></div>
      <div className={`set-part is-${tab}`} key={tab} role="group" aria-label={names[tab]}>
        {tab === 'days' ? (
          <>
            <p className="set-hint">{s.setDaysHint}</p>
            <div className="set-figures">{LIMIT_KINDS.map((kind) => figure(s.kinds[kind] ?? kind, form.days[kind], (next) => set({ days: { ...form.days, [kind]: next } }), s.unitDays, defaults.days[kind], undefined, DAY_STEPS))}</div>
          </>
        ) : tab === 'limits' ? (
          <div className="set-figures">
            {Object.keys(form.space).map((name) => figure(name === 'hpc_percent' ? s.hpcLine : s.driveLine(name), form.space[name], (next) => set({ space: { ...form.space, [name]: next } }), name === 'hpc_percent' ? '%' : 'GB', defaults.space[name], undefined, name === 'hpc_percent' ? PERCENT_STEPS : GB_STEPS))}
            {/* The two that make one sentence stand in one line of the two columns. */}
            {Object.keys(form.space).length % 2 === 1 && figure(s.quiet, form.quiet, (next) => set({ quiet: next }), s.unitHours, defaults.quiet_hours, s.quietHint, HOUR_STEPS)}
            {figure(s.bigSize, form.bigGb, (next) => set({ bigGb: next }), 'GB', Math.round(defaults.big.bytes / 1024 ** 3), s.bigHint)}
            {figure(s.bigFiles, form.bigFiles, (next) => set({ bigFiles: next }), s.unitFiles, defaults.big.files, s.bigHint)}
            {Object.keys(form.space).length % 2 === 0 && figure(s.quiet, form.quiet, (next) => set({ quiet: next }), s.unitHours, defaults.quiet_hours, s.quietHint, HOUR_STEPS)}
            {figure(s.records, form.records, (next) => set({ records: next }), s.unitDays, defaults.keep_records, s.recordsHint, DAY_STEPS)}
          </div>
        ) : tab === 'places' ? (
          <div className="set-areas">
            {area(s.workRoots, s.workRootsHint, form.roots, (next) => set({ roots: next }), rootsWrong)}
            {area(s.projectList, s.projectListHint, form.projects, (next) => set({ projects: next }), projectsWrong)}
            {area(s.readToo, s.readTooHint, form.readToo, (next) => set({ readToo: next }))}
            {area(s.cloudTops, s.cloudTopsHint, form.tops, (next) => set({ tops: next }))}
            <label className="field"><span>{t.folders.cloudClasses}</span><input className="mono" spellCheck={false} value={form.classes} aria-invalid={classesWrong !== null || undefined} onChange={(event) => { set({ classes: event.target.value }); setClassesWrong(null); }} />{classesWrong !== null ? <small className="field-problem" role="alert">{classesWrong}</small> : <small>{t.folders.cloudClassesHint}</small>}</label>
          </div>
        ) : tab === 'guard' ? (
          <div className="set-areas">
            {area(s.protectedPaths, s.protectedHint, form.guarded, (next) => set({ guarded: next }))}
            <details className="set-built"><summary>{s.builtInPaths(policy.built_in.length)}</summary><ul>{policy.built_in.map((one) => <li key={one.path}><span className="mono" title={one.path}>{one.path}</span><small>{s.levels[one.level ?? 'all'] ?? one.level}</small></li>)}</ul></details>
            {(policy.imported ?? 0) > 0 && <KeepList count={policy.imported ?? 0} mcpUrl={mcpUrl} onState={onState} />}
          </div>
        ) : tab === 'who' ? <SettingsLog state={state} mcpUrl={mcpUrl} onState={onState} /> : (
          <div className="set-lines">
            <label className="set-switch"><span>{s.tellWindow}<small>{s.tellHint}</small></span><input value={form.tell} placeholder={s.tellNobody} onChange={(event) => set({ tell: event.target.value })} /></label>
            <label className="set-switch"><span>{s.tellWhose}<small>{s.tellWhoseHint}</small></span><Switch checked={policy.tell_whose} label={s.tellWhose} onChange={async (on) => { const next = await run(() => api.placesPolicy(mcpUrl, { tell_whose: on }), s.saved); if (next !== undefined) onState(next); }} /></label>
          </div>
        )}
      </div>
      {tab !== 'who' && <div className="form-actions set-actions">{wrong && <span className="set-wrong" role="status">{s.setWrong}</span>}<button type="button" className="btn btn-sm" disabled={!changed} onClick={() => setForm(start)}>{t.common.cancel}</button><ActionButton className="btn btn-primary btn-sm" disabled={!changed || wrong} onAction={save}>{t.common.save}</ActionButton></div>}
    </div>
  );
}
