// Settings that others asked to change, in plain words, with a yes or a no; who may change
// settings by themselves; and the record of what was changed, each entry with a way back.
import { useEffect, useState } from 'react';
import { ApiError, type ConfigChange, type PlaceConfig, type PlacesState } from './api';
import { useConsole } from './App';
import { ActionButton, Icon, Pill, formatFullTime, formatTime } from './format';
import { useI18n, type Messages } from './i18n';
import { placeReason } from './placeReasons';
import { FoldCard, ScrollArea, bytesText } from './PlacesKit';

/** What a setting is called on this page. */
export function settingName(name: string, t: Messages): string {
  const s = t.folders.cfg;
  const [head, ...rest] = name.split('.');
  const of = rest.join('.');
  if (head === 'days') return of === '' ? s.daysAll : s.days(t.places.kinds[of] ?? of);
  if (head === 'rules') return of === '' ? s.rulesAll : s.rule(t.places.ruleNames[of] ?? of);
  if (head === 'space') return of === '' ? s.spaceAll : of === 'hpc_percent' ? t.places.hpcLine : s.space(of);
  if (head === 'programs') return s.programs[of] ?? s.programsAll;
  if (head === 'old') { const group = rest[0] ?? ''; const who = t.places.oldNames[group] ?? group; return rest[1] === 'by' ? s.oldBy(who) : s.oldDays(who); }
  if (head === 'big') return of === 'files' ? s.bigFiles : s.big;
  return s.names[head] ?? s.other;
}

const item = (value: unknown, t: Messages): string => {
  if (value === null || typeof value !== 'object') return String(value);
  const one = value as { name?: string; path?: string; mode?: string };
  if (one.path !== undefined) return [one.name !== undefined ? `${one.name} = ${one.path}` : one.path, one.mode === 'read' ? t.folders.readOnly : null].filter(Boolean).join(' · ');
  return JSON.stringify(value);
};

/** A value of a setting, as the page would show it. */
export function settingValue(name: string, value: unknown, t: Messages): string {
  const s = t.folders.cfg;
  const [head, ...rest] = name.split('.');
  const of = rest.join('.');
  if (value === null || value === undefined || value === '') return s.none;
  if (typeof value === 'boolean') return head === 'record_only' ? (value ? s.recordOnly : s.inForce) : value ? s.on : s.off;
  if (Array.isArray(value)) return value.length === 0 ? s.none : value.length <= 2 ? value.map((one) => item(one, t)).join('，') : s.count(value.length);
  if (typeof value === 'number') {
    if (head === 'days' || head === 'keep_records' || (head === 'old' && rest[1] !== 'by')) return `${value} ${t.places.unitDays}`;
    if (head === 'space') return of === 'hpc_percent' ? `${value}%` : `${value} GB`;
    if (head === 'quiet_hours') return `${value} ${t.places.unitHours}`;
    if (head === 'big') return of === 'files' ? `${value.toLocaleString(t.dateLocale)} ${t.places.unitFiles}` : bytesText(value);
    if (head === 'programs') return of === 'cpu' || of === 'gpu' ? `${value}%` : s.minutes(value);
    return String(value);
  }
  if (typeof value === 'string') {
    if (head === 'rules') return t.places.modes[value] ?? value;
    if (head === 'programs') return (of === 'heavy' ? t.programs.heavyModes : t.programs.idleModes)[value] ?? value;
    if (head === 'old' && rest[1] === 'by') return value === 'ai' ? t.places.oldAi : t.places.oldMe;
    return value;
  }
  const whole = value as { bytes?: number; files?: number };
  if (head === 'big' && whole.bytes !== undefined) return `${bytesText(whole.bytes)} / ${(whole.files ?? 0).toLocaleString(t.dateLocale)} ${t.places.unitFiles}`;
  return s.changedValue;
}

const isEntry = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) && (value as { path?: string }).path !== undefined;

/** What came into a list or went out of it, where a change is that of one entry; null for any other change. */
function entrySaid(change: ConfigChange, t: Messages): string | null {
  const s = t.folders.cfg;
  if (isEntry(change.to) && (change.from === null || change.from === undefined)) return s.adds(item(change.to, t));
  if (isEntry(change.from) && (change.to === null || change.to === undefined)) return s.drops(item(change.from, t));
  if (isEntry(change.from) && isEntry(change.to)) return item(change.to, t);
  return null;
}

/** One change in a sentence: a list says what comes and what goes, anything else where from and where to. */
function ChangeLine({ change }: { change: ConfigChange }) {
  const { t } = useI18n();
  const s = t.folders.cfg;
  const name = settingName(change.name, t);
  const entry = entrySaid(change, t);
  if (entry !== null) return <li><span>{name}</span><b>{entry}</b></li>;
  if (Array.isArray(change.from) && Array.isArray(change.to)) {
    const was = new Set(change.from.map((one) => JSON.stringify(one)));
    const now = new Set(change.to.map((one) => JSON.stringify(one)));
    const added = change.to.filter((one) => !was.has(JSON.stringify(one)));
    const gone = change.from.filter((one) => !now.has(JSON.stringify(one)));
    return <li><span>{name}</span><b>{[...added.map((one) => s.adds(item(one, t))), ...gone.map((one) => s.drops(item(one, t)))].join('；') || s.changedValue}</b></li>;
  }
  return <li><span>{name}</span><b><s>{settingValue(change.name, change.from, t)}</s><Icon name="down" size={12} />{settingValue(change.name, change.to, t)}</b></li>;
}

/** What waits: who asks for what and why, and the two answers. */
export function Requests({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: () => Promise<unknown> }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const [config, setConfig] = useState<PlaceConfig | null>(null);
  const [refusing, setRefusing] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const waiting = state.requests ?? 0;
  useEffect(() => {
    if (waiting === 0) { setConfig(null); return undefined; }
    let live = true;
    api.placesConfig(mcpUrl).then((found) => live && setConfig(found), () => undefined);
    return () => { live = false; };
  }, [api, mcpUrl, waiting]);
  const rows = config?.requests ?? [];
  if (waiting === 0 || rows.length === 0) return null;
  const answer = async (id: string, act: 'grant' | 'refuse') => {
    const next = await run(() => api.placesConfigDecide(mcpUrl, { act, id, ...(act === 'refuse' && reason.trim() !== '' ? { reason: reason.trim() } : {}) }), act === 'grant' ? s.granted : s.refused);
    if (next === undefined) return;
    setConfig(next);
    setRefusing(null);
    setReason('');
    await onState();
  };
  return (
    <FoldCard id="requests" name={s.requests} pill={<Pill tone="warn">{s.requestCount(rows.length)}</Pill>}>
      <ScrollArea label={s.requests}><ul className="place-rows req-rows">
        {rows.map((one) => (
          <li key={one.id} className="place-row req">
            <div className="req-head">
              <b>{one.by}</b>
              <time title={formatFullTime(one.at, t.dateLocale)}>{formatTime(one.at, t.dateLocale)}</time>
              <span className="req-who">{one.decides === 'scheduler' ? s.schedulerToo : s.onlyYou}</span>
            </div>
            <ul className="req-changes">{one.changes.map((change) => <ChangeLine key={change.name} change={change} />)}</ul>
            {one.reason !== null && one.reason !== '' && <p className="req-reason">{one.reason}</p>}
            {one.checks.length > 0 && <ul className="req-checks">{one.checks.map((check) => <li key={check.note} className={check.ok ? 'is-ok' : 'is-not'}><Icon name={check.ok ? 'check' : 'alert'} size={13} />{placeReason(check.note, t.dateLocale)}</li>)}</ul>}
            <div className="req-acts">
              {refusing === one.id ? (
                <>
                  <input autoFocus value={reason} placeholder={s.refuseWhy} aria-label={s.refuseWhy} onChange={(event) => setReason(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void answer(one.id, 'refuse'); if (event.key === 'Escape') setRefusing(null); }} />
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setRefusing(null)}>{t.common.cancel}</button>
                  <ActionButton className="btn btn-sm" onAction={() => answer(one.id, 'refuse')}>{s.refuse}</ActionButton>
                </>
              ) : (
                <>
                  <button type="button" className="btn btn-sm" onClick={() => { setRefusing(one.id); setReason(''); }}>{s.refuse}</button>
                  <ActionButton className="btn btn-sm btn-primary" onAction={() => answer(one.id, 'grant')}>{s.grant}</ActionButton>
                </>
              )}
            </div>
          </li>
        ))}
      </ul></ScrollArea>
    </FoldCard>
  );
}

/** Folders inside protected ones that the user let go by name: by whom, on which words, until when, and the way back. */
export function Opened({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: () => Promise<unknown> }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const rows = state.opened ?? [];
  if (rows.length === 0) return null;
  const close = async (path: string) => { if (await run(() => api.placesProtect(mcpUrl, path), s.protectedAgain) !== undefined) await onState(); };
  return (
    <FoldCard id="opened" name={s.opened} pill={<Pill tone="muted">{rows.length}</Pill>}>
      <ScrollArea label={s.opened}><ul className="place-rows opened-rows">
        {rows.map((one) => (
          <li key={one.path} className="place-row opened">
            <div className="opened-main">
              <b className="mono" title={one.path}>{one.path}</b>
              <small title={formatFullTime(one.until, t.dateLocale)}>{s.openedBy(one.by === 'operator' ? s.you : one.by, formatTime(one.until, t.dateLocale))}</small>
              {one.said !== '' && <p className="req-reason">{one.said}</p>}
            </div>
            <ActionButton className="btn btn-sm" label={`${s.protectAgain} ${one.path}`} onAction={() => close(one.path)}>{s.protectAgain}</ActionButton>
          </li>
        ))}
      </ul></ScrollArea>
    </FoldCard>
  );
}

const CAN_UNDO = ['changed', 'granted', 'undone'];

/** Who may change settings without asking, and what was changed, newest first; an entry can be taken back. */
/** The keep list that was imported, looked through when it is opened; an entry goes at the operator's word alone. */
export function KeepList({ count, mcpUrl, onState }: { count: number; mcpUrl: string; onState: (next: PlacesState) => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const [list, setList] = useState<Awaited<ReturnType<typeof api.placesKept>> | 'failed' | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    const wait = window.setTimeout(() => { api.placesKept(mcpUrl, find.trim()).then((found) => live && setList(found), () => live && setList((old) => old ?? 'failed')); }, 200);
    return () => { live = false; window.clearTimeout(wait); };
  }, [api, mcpUrl, open, find, count]);
  const drop = async (path: string) => { const next = await run(() => api.placesRelease(mcpUrl, path), s.keptDropped); if (next !== undefined) onState(next); };
  return (
    <details className="set-built set-kept" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{s.keptPaths(count)}</summary>
      <p className="set-hint">{s.keptHint}</p>
      <label className="search-field"><Icon name="search" size={13} /><input type="search" value={find} placeholder={s.keptFind} aria-label={s.keptFind} spellCheck={false} onChange={(event) => setFind(event.target.value)} /></label>
      {list === null ? <p className="cloud-fold-empty">{t.folders.loading}</p> : list === 'failed' ? <p className="cloud-fold-empty">{s.readFailed}</p> : list.found === 0 ? <p className="cloud-fold-empty">{s.keptNone}</p> : (
        <>
          <ul>{list.items.map((one) => <li key={one.path}><span className="mono" title={one.path}>{one.path}</span><small>{s.levels[one.level ?? 'all'] ?? one.level}</small><ActionButton className="btn btn-sm btn-quiet" label={`${s.keptDrop} ${one.path}`} onAction={() => drop(one.path)}>{s.keptDrop}</ActionButton></li>)}</ul>
          {list.found > list.items.length && <p className="set-hint">{s.keptMore(list.items.length, list.found)}</p>}
        </>
      )}
    </details>
  );
}

export function SettingsLog({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: (next: PlacesState) => void }) {
  const { api, run, notify } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const [config, setConfig] = useState<PlaceConfig | null | 'failed'>(null);
  const [name, setName] = useState('');
  const policy = JSON.stringify(state.policy);
  useEffect(() => {
    let live = true;
    api.placesConfig(mcpUrl).then((found) => live && setConfig(found), () => live && setConfig((old) => old ?? 'failed'));
    return () => { live = false; };
  }, [api, mcpUrl, policy, state.requests]);
  const names = state.policy.schedulers ?? [];
  const put = async (list: string[]) => { const next = await run(() => api.placesPolicy(mcpUrl, { schedulers: list }), t.places.saved); if (next !== undefined) onState(next); };
  const undo = async (id: string) => {
    try {
      const next = await api.placesConfigDecide(mcpUrl, { act: 'undo', id });
      // The settings are read anew first: "taken back" is said when they show it.
      onState(await api.placesState(mcpUrl));
      setConfig(next);
      notify('ok', s.undone);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'CHANGED_SINCE') notify('danger', s.changedSince); else await run(() => Promise.reject(error));
    }
  };
  const log = config === null || config === 'failed' ? [] : config.log;
  const taken = new Set(log.map((one) => one.undoes).filter((id): id is string => typeof id === 'string'));
  return (
    <div className="set-who">
      <section>
        <h4>{s.whoMay}</h4>
        <p className="set-hint">{s.whoMayHint}</p>
        <div className="set-names">
          {names.map((one) => <span key={one} className="set-name">{one}<button type="button" aria-label={s.dropName(one)} title={s.dropName(one)} onClick={() => void put(names.filter((each) => each !== one))}><Icon name="close" size={11} /></button></span>)}
          <form onSubmit={(event) => { event.preventDefault(); const next = name.trim(); if (next !== '' && !names.includes(next)) void put([...names, next]).then(() => setName('')); }}>
            <input value={name} placeholder={s.addName} aria-label={s.addName} onChange={(event) => setName(event.target.value)} />
          </form>
        </div>
      </section>
      <section>
        <h4>{s.record}</h4>
        {config === null ? <p className="cloud-fold-empty">{t.folders.loading}</p> : log.length === 0 ? <p className="cloud-fold-empty">{config === 'failed' ? t.places.readFailed : s.noRecord}</p> : (
          <ul className="set-log">
            {/* What was taken back already, and the taking back itself, are not offered again. */}
            {log.slice(0, 40).map((one) => (
              <li key={`${one.id}${one.at}${one.what}`}>
                <time title={formatFullTime(one.at, t.dateLocale)}>{formatTime(one.at, t.dateLocale)}</time>
                <span className="set-log-what" title={one.reason ?? undefined}><b>{one.by === 'operator' ? s.you : one.by}</b> {(one.what === 'granted' || one.what === 'refused') && one.asked_by !== undefined ? s.decided(one.what === 'granted', one.asked_by) : s.logWhat[one.what] ?? one.what} · {(one.changes ?? []).length > 0 ? one.changes!.map((change) => `${settingName(change.name, t)}：${entrySaid(change, t) ?? settingValue(change.name, change.to, t)}`).join('，') : [...new Set(one.names.map((each) => settingName(each, t)))].join('，')}</span>
                {one.id.startsWith('chg_') && CAN_UNDO.includes(one.what) && one.what !== 'undone' && !taken.has(one.id) ? <ActionButton className="btn btn-sm btn-quiet" onAction={() => undo(one.id)}>{s.undo}</ActionButton> : <span />}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
