// Old conversations of the AI programs, caches, and folders that are over, here and in the cloud:
// what each group would give, who decides about it, and the order to clear it. Each one is looked
// at again before it goes; what cannot be confirmed stays.
import { useEffect, useRef, useState } from 'react';
import { ApiError, type OldGroup, type OldItem, type OldState } from './api';
import { ConfirmDialog, useConsole } from './App';
import { ActionButton, Icon, MoreButton, Pill, ProviderMark, Segmented, Switch, clientDisplayName, formatTime } from './format';
import { useI18n } from './i18n';
import { Fold, FoldCard, Progress, SlideDialog, Slider, gbText, tail, useFolded } from './PlacesKit';

const PROVIDER: Record<string, string> = { claude: 'anthropic', codex: 'openai', antigravity: 'google', 'grok-build': 'xai-build' };
const SECTIONS: { id: string; of: (one: OldGroup) => boolean }[] = [
  { id: 'tasks', of: (one) => one.kind === 'tasks' }, { id: 'talks', of: (one) => one.kind === 'talks' },
  { id: 'caches', of: (one) => one.kind === 'logs' || one.kind === 'caches' }, { id: 'places', of: (one) => one.kind === 'places' },
];

/** One of a group: what it is, when it was last used, and whether it is to stay. */
function OldLine({ one, chosen, onChoose, onKeep }: { one: OldItem; chosen?: boolean; onChoose?: (on: boolean) => void; onKeep: (keep: boolean) => void }) {
  const { t } = useI18n();
  const s = t.places;
  const name = one.title ?? (one.cwd !== undefined ? tail(one.cwd) : tail(one.path));
  return (
    <li className={`old-item ${one.keep ? 'is-kept' : ''}`}>
      {onChoose !== undefined && <span className="check place-check"><input type="checkbox" checked={chosen} disabled={one.keep || one.open} aria-label={s.pick(name)} onChange={(event) => onChoose(event.target.checked)} /><span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span></span>}
      <span className="old-item-name"><b title={one.path}>{name}</b><small>{[one.title !== undefined && one.cwd !== undefined ? tail(one.cwd) : null, s.lastUsed(formatTime(one.last, t.dateLocale))].filter(Boolean).join(' · ')}</small></span>
      {one.open ? <Pill tone="ok">{s.oldOpen}</Pill> : one.pin ? <Pill tone="info">{s.oldPinned}</Pill> : null}
      <span className="old-item-size">{one.unmeasured ? '—' : gbText(one.bytes / 1024 ** 3)}</span>
      <button type="button" className="btn btn-sm btn-quiet" aria-pressed={one.keep} onClick={() => onKeep(!one.keep)}>{one.keep ? s.unkeep : s.keep}</button>
    </li>
  );
}

/** What stands behind a group: after how long it counts as old and what each choice gives, who decides, and its largest. */
function OldMore({ group, mcpUrl, at, onState, onClear }: { group: OldGroup; mcpUrl: string; at: string | null; onState: (next: OldState) => void; onClear: (ids: string[], gb: number) => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [items, setItems] = useState<OldItem[] | null>(null);
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    api.placesOldItems(mcpUrl, group.group, all).then((found) => live && setItems(found.items), () => live && setItems([]));
    return () => { live = false; };
  }, [api, mcpUrl, group.group, group.days, all, at]);
  // Clearing by itself is asked about once where it takes the operator's own conversations.
  const [autoAsk, setAutoAsk] = useState(false);
  const least = group.least ?? 0;
  const change = async (part: { days?: number; by?: OldGroup['by'] }) => {
    if (await run(() => api.placesPolicy(mcpUrl, { old: { [group.group]: part } }), s.saved) === undefined) { if (part.days !== undefined) { said.current = group.days; setDays(group.days); } return; }
    const next = await run(() => api.placesOld(mcpUrl));
    if (next !== undefined) onState(next);
  };
  const keep = async (path: string, on: boolean) => {
    const next = await run(() => api.placesOldKeep(mcpUrl, { paths: [path], keep: on }));
    if (next === undefined) return;
    setItems((list) => list?.map((one) => (one.path === path ? { ...one, keep: on } : one)) ?? null);
    onState(next);
  };
  const ages = Object.entries(group.ages ?? {}).map(([days, [count, gb]]) => ({ days: Number(days), count, gb })).sort((left, right) => left.days - right.days);
  // The thumb is followed at once; what it stands on is saved when it is let go.
  const [days, setDays] = useState(group.days);
  // What was said last: moved back right after, it is saved again, though the page has not read the first yet.
  const said = useRef(group.days);
  useEffect(() => { said.current = group.days; setDays(group.days); }, [group.days]);
  const gives = ages.find((one) => one.days === days) ?? { count: group.old.items, gb: group.old.gb };
  const shown = items?.slice(0, 40) ?? [];
  const picked = shown.filter((one) => chosen.has(one.path));
  return (
    <div className="old-more">
      {group.kind === 'logs' && <p className="old-hint">{s.oldLogsHint}</p>}
      {ages.length > 1 && (
        <div className="old-slide">
          <span className="old-slide-head"><b>{s.oldAfter}</b><span className={days === group.days ? '' : 'is-moving'}><strong>{s.oldDays(days)}</strong>{t.folders.gives(gives.count, gbText(gives.gb))}</span></span>
          <Slider label={s.oldAfter} steps={ages.map((one) => one.days)} value={days} text={`${s.oldDays(days)}, ${s.oldGives(gives.count)}`} onChange={setDays} onCommit={(next) => { if (next === said.current) return; said.current = next; void change({ days: next }); }} />
          <span className="old-slide-ends" aria-hidden="true"><small>{s.oldDays(ages[0].days)}</small><small>{s.oldDays(ages[ages.length - 1].days)}</small></span>
        </div>
      )}
      <div className="old-rule">
        <span>{s.oldDecides}<small>{group.by === 'auto' ? `${s.oldAutoHint}${group.days < least ? s.oldAutoLeast(least) : ''}` : group.by === 'ai' ? group.kind === 'talks' ? s.oldAiTalks : s.oldAiHint : s.oldMeHint}</small></span>
        <Segmented size="sm" label={s.oldDecides} value={group.by} onChange={(by) => { if (by === 'auto' && group.kind === 'talks') setAutoAsk(true); else void change({ by }); }} options={[{ id: 'operator', label: s.oldMe }, { id: 'ai', label: s.oldAi }, { id: 'auto', label: s.oldAuto }]} />
      </div>
      {autoAsk && <ConfirmDialog title={s.oldAutoTitle} message={s.oldAutoText(Math.max(group.days, least))} confirmLabel={s.oldAutoConfirm} onClose={() => setAutoAsk(false)} onConfirm={() => change({ by: 'auto' })} />}
      <div className="old-list-head">
        <label className="cloud-switch place-switch">{s.oldShowAll}<Switch checked={all} label={s.oldShowAll} onChange={setAll} /></label>
        {picked.length > 0 && <button type="button" className="btn btn-sm place-danger" onClick={() => onClear(picked.map((one) => one.path), picked.reduce((sum, one) => sum + one.bytes, 0) / 1024 ** 3)}>{s.oldClearPicked(picked.length)}</button>}
      </div>
      {items === null ? <p className="cloud-fold-empty">{t.console.loading}</p> : shown.length === 0 ? <p className="cloud-fold-empty">{s.oldNone}</p> : (
        <ul className="old-items">{shown.map((one) => <OldLine key={one.path} one={one} chosen={chosen.has(one.path)} onChoose={(on) => setChosen((was) => { const next = new Set(was); if (on) next.add(one.path); else next.delete(one.path); return next; })} onKeep={(on) => void keep(one.path, on)} />)}</ul>
      )}
    </div>
  );
}

export function OldOnes({ mcpUrl, onChanged }: { mcpUrl: string; onChanged: () => Promise<unknown> }) {
  const { api, run, notify } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [state, setState] = useState<OldState | null | 'failed'>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [restFolded, setRestFolded] = useFolded('old.none', true);
  const [asking, setAsking] = useState<{ groups: string[]; ids: string[]; items: number; gb: number; talks: boolean } | null>(null);
  const was = useRef(false);
  const data = state === null || state === 'failed' ? null : state;
  const busy = data?.looking === true || data?.clearing !== null && data?.clearing !== undefined;
  useEffect(() => {
    let live = true;
    const whole = () => api.placesOld(mcpUrl).then((next) => { if (live) setState(next); }, () => { if (live) setState((old) => (old === null ? 'failed' : old)); });
    // While a look or an order is under way only how far it is gets read; the whole once it is over.
    const load = busy ? () => api.placesOldProgress(mcpUrl).then((part) => {
      if (!live) return undefined;
      if (!part.looking && part.clearing === null) return whole();
      setState((old) => (old === null || old === 'failed' ? old : { ...old, ...part }));
      return undefined;
    }, () => undefined) : whole;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, busy ? 1500 : 60_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl, busy]);
  // When an order is through: what went, in one sentence, and the rest of the page read anew.
  const clearing = data?.clearing ?? null;
  useEffect(() => {
    if (was.current && clearing === null && data !== null) { const last = data.runs[0]; if (last !== undefined) notify('ok', s.oldDone(last.removed, gbText(last.gb), Object.values(last.stays).reduce((sum, count) => sum + count, 0))); void onChanged(); }
    was.current = clearing !== null;
  }, [clearing, data, notify, onChanged, s]);
  const name = (one: OldGroup) => s.oldNames[one.group] ?? one.group;
  const clear = async () => {
    if (asking === null || data === null) return;
    try {
      setState(await api.placesOldClear(mcpUrl, { groups: asking.groups, ids: asking.ids, ...(data.at === null ? {} : { seen: data.at }) }));
    } catch (error) {
      const why = error instanceof ApiError ? s.oldFaults[error.code] : undefined;
      if (why === undefined) { await run(() => Promise.reject(error)); } else { notify('danger', why); setState(await api.placesOld(mcpUrl).catch(() => data)); }
    }
    setAsking(null);
  };
  const hasOld = (one: OldGroup) => one.old.items > 0 || one.asked !== null;
  const rest = data?.groups.filter((one) => one.all.items > 0 && !hasOld(one)).length ?? 0;
  const ready = data?.groups.filter((one) => one.kind !== 'talks' && one.old.items > 0) ?? [];
  const sum = ready.reduce((total, one) => total + one.old.gb, 0);
  return (
    <FoldCard id="old" name={s.old} pill={data?.at ? <Pill tone="muted">{data.looking ? s.oldLooking : s.oldListed(formatTime(data.at, t.dateLocale))}</Pill> : undefined}
      tools={data === null ? undefined : <><ActionButton className="btn btn-sm" disabled={busy} onAction={async () => { const next = await run(() => api.placesOldLook(mcpUrl)); if (next !== undefined) setState(next); }}>{s.oldLook}</ActionButton>{ready.length > 1 && <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => setAsking({ groups: ready.map((one) => one.group), ids: [], items: ready.reduce((total, one) => total + one.old.items, 0), gb: sum, talks: false })}>{s.oldClearAll(gbText(sum))}</button>}</>}>
      {state === null ? <p className="cloud-empty">{t.console.loading}</p> : data === null ? <p className="cloud-empty">{s.readFailed}</p> : data.at === null ? <p className="cloud-empty">{data.looking ? s.oldLooking : s.oldNotYet}</p> : (
        <>
          {clearing !== null && <Progress text={s.oldClearing(clearing.done, clearing.of)} note={gbText(clearing.gb)} done={clearing.done} of={clearing.of} />}
          {SECTIONS.map((section) => {
            const rows = data.groups.filter((one) => section.of(one) && (one.all.items > 0 || one.asked !== null) && (!restFolded || hasOld(one) || open === one.group));
            return rows.length === 0 ? null : (
              <section className="old-section" key={section.id}>
                <h3>{s.oldSections[section.id]}</h3>
                <ul className="place-rows">
                  {rows.map((one) => (
                    <li key={one.group} className={`place-row ${open === one.group ? 'is-open' : ''}`}>
                      <div className={`place-line who-line old-line ${one.asked !== null ? 'has-ask' : ''}`}>
                        {one.client !== null ? <ProviderMark provider={PROVIDER[one.client] ?? null} size="sm" /> : <span className="old-icon"><Icon name={one.cloud ? 'cloud' : one.kind === 'caches' ? 'restart' : one.kind === 'logs' ? 'file' : 'folder'} size={15} /></span>}
                        <span className="place-name"><b>{one.client !== null ? clientDisplayName(one.client) : name(one)}</b><small>{one.asked !== null ? s.oldAsked(one.asked.by, gbText(one.asked.gb)) : [one.by === 'auto' ? s.oldAutoShort : null, one.by === 'auto' && one.cleared_at != null ? s.oldAutoLast(formatTime(one.cleared_at, t.dateLocale)) : null, s.oldAll(one.all.items, gbText(one.all.gb)), one.kind === 'caches' ? null : s.oldUnused(one.days), one.by === 'ai' ? s.oldAiShort : null].filter(Boolean).join(' · ')}</small></span>
                        {one.asked !== null && <button type="button" className="btn btn-sm btn-quiet old-refuse" onClick={async () => { const next = await run(() => api.placesOldRefuse(mcpUrl, { groups: [one.group] })); if (next !== undefined) setState(next); }}>{s.oldRefuse}</button>}
                        <span className="place-size">{one.old.items === 0 ? '—' : gbText(one.old.gb)}<small>{s.oldCount(one.old.items)}</small></span>
                        {one.kind !== 'talks' && <button type="button" className="btn btn-sm old-act" disabled={busy || one.old.items === 0} onClick={() => setAsking({ groups: [one.group], ids: one.asked?.paths ?? [], items: one.asked?.paths?.length ?? one.old.items, gb: one.asked?.paths === undefined ? one.old.gb : one.asked.gb, talks: false })}>{s.clean}</button>}
                        {one.kind === 'talks' && <button type="button" className="btn btn-sm old-act" aria-expanded={open === one.group} onClick={() => setOpen(open === one.group ? null : one.group)}>{s.oldPick}</button>}
                        <MoreButton open={open === one.group} onToggle={() => setOpen(open === one.group ? null : one.group)} label={s.oldMoreOf(name(one))} />
                      </div>
                      <Fold open={open === one.group}><OldMore group={one} mcpUrl={mcpUrl} at={data.at} onState={setState} onClear={(ids, gb) => setAsking({ groups: [one.group], ids, items: ids.length, gb, talks: one.kind === 'talks' })} /></Fold>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {rest > 0 && <button type="button" className="link who-all old-rest" aria-expanded={!restFolded} onClick={() => setRestFolded(!restFolded)}>{restFolded ? t.folders.oldRest(rest) : s.whyLess}</button>}
          {data.runs.length > 0 && <p className="old-last">{s.oldLast(formatTime(data.runs[0].at, t.dateLocale), data.runs[0].by === 'operator' ? s.oldYou : data.runs[0].by === 'AGORA' ? s.oldByItself : data.runs[0].by, data.runs[0].removed, data.runs[0].gb > 0 ? gbText(data.runs[0].gb) : '0 MB')}<button type="button" className="link" onClick={async () => {
            const got = await run(() => api.placesOldTable(mcpUrl, data.runs[0].run));
            if (got === undefined) return;
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob([got.csv], { type: 'text/csv;charset=utf-8' })); link.download = `agora-${data.runs[0].run}.csv`; link.click();
            window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
          }}>{s.oldTable}</button></p>}
        </>
      )}
      {asking !== null && <SlideDialog title={s.oldConfirm(asking.items)} message={`${s.oldConfirmText(gbText(asking.gb))}${asking.talks ? ` ${s.oldConfirmTalks}` : ''}`} slide={t.folders.slideClean} plain={s.clean} onClose={() => setAsking(null)} onConfirm={clear} />}
    </FoldCard>
  );
}
