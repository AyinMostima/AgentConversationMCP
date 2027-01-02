// Release lists: a window looked through folders the keep list protects and asks to let exactly
// these items go. The operator approves a list as a whole or leaves groups out of it; everything
// outside the list stays protected. Details are read only when a list is opened, items a page at
// a time, and a list is read again by itself only while it is being cleared.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, type Counted, type PlacesState, type ReleaseBrief, type ReleaseGroup, type ReleaseItem, type ReleaseList, type ReleaseRun, type ReleaseSaid, type ReleaseWhy } from './api';
import { useConsole } from './App';
import { ActionButton, Icon, Pill, formatFullTime, formatTime } from './format';
import { useI18n } from './i18n';
import { Check, Fold, FoldArrow, FoldCard, Progress, ScrollArea, SlideConfirm, bytesText } from './PlacesKit';
import { reasonOf, releaseText, type ReleaseText } from './placesReleaseText';
import './placesRelease.css';

const STORE = /^(b2:[^/]+\/|drive:)/;
const OVER = ['done', 'refused', 'withdrawn', 'expired'];
const NO_RUNS: ReadonlySet<string> = new Set();
/** So many runs of a group stand on the page as they are; more move in a bounded area. */
const RUNS_FREE = 10;
const isOver = (one: ReleaseBrief) => OVER.includes(one.state);
/** What of a list changes while it is decided and cleared: a list read earlier is compared by it. */
const signature = (one: ReleaseBrief) => [one.state, one.removed.items, one.gone.items, one.stays.items, one.left_out.items, one.halt ?? '', one.until ?? '', one.stopped === true].join('|');
const count = (value: number, locale: string) => value.toLocaleString(locale);

/** A path cut in the middle where it is too long: its end stays readable, the whole stands in the title. */
const Path = memo(function Path({ text, title }: { text: string; title?: string }) {
  const cut = text.lastIndexOf('/', text.length - 2);
  return (
    <span className="rel-path" title={title ?? text}>
      {cut > 0 && <span>{text.slice(0, cut + 1)}</span>}
      <span>{cut > 0 ? text.slice(cut + 1) : text}</span>
    </span>
  );
});

/** How much lies on B2 and how much on Drive; a store with nothing is not named. */
function split(b2: Counted, drive: Counted): string[] {
  return [b2.items > 0 ? `B2 ${bytesText(b2.bytes)}` : null, drive.items > 0 ? `Drive ${bytesText(drive.bytes)}` : null].filter((one): one is string => one !== null);
}

/** One of the four short lines of a run. */
function Said({ label, said, s }: { label: string; said?: ReleaseSaid; s: ReleaseText }) {
  if (said === undefined) return null;
  return <><dt>{label}</dt><dd>{said.text}{said.more !== undefined && said.more > 0 && <small>{s.more(said.more)}</small>}</dd></>;
}

const ItemRow = memo(function ItemRow({ one, under, s, locale }: { one: ReleaseItem; under: string; s: ReleaseText; locale: string }) {
  const bare = one.path.replace(STORE, '');
  const at = bare.indexOf(`${under}/`);
  // A folder that is the run itself is shown by its own name.
  const shown = (at === -1 ? bare : bare.slice(at + under.length + 1)) || `${under.split('/').at(-1)}/`;
  const why = one.state === 'stays' || one.state === 'refused' ? reasonOf(one.code, one.why, s) : null;
  return (
    <li className={`rel-item is-${one.state}`}>
      <small className="rel-store">{one.path.startsWith('b2:') ? 'B2' : 'Drive'}</small>
      <Path text={shown} title={one.guard === undefined ? one.path : `${one.path}\n${s.guard(one.guard)}`} />
      {one.state !== 'ready' && <span className="rel-item-state" title={why?.fact ?? undefined}>{why === null ? s.itemStates[one.state] : why.text}</span>}
      {one.files !== undefined && <span className="rel-item-files">{s.files(one.files.toLocaleString(locale))}</span>}
      <span className="rel-item-size">{bytesText(one.bytes)}</span>
    </li>
  );
});

/** One run of a group: what it is, where the original is, and its items, read when it is opened. */
const RunRow = memo(function RunRow({ listId, mcpUrl, group, run, pickable, picked, progress, onPick, s, locale }: {
  listId: string; mcpUrl: string; group: string; run: ReleaseRun; pickable: boolean; picked: boolean; /** Whether the list is being cleared or was. */ progress: boolean;
  onPick: (group: string, run: string, on: boolean) => void; s: ReleaseText; locale: string;
}) {
  const { api } = useConsole();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<{ items: ReleaseItem[]; all: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    setFailed(false);
    api.placesReleaseItems(mcpUrl, listId, { run: run.id }).then((found) => { if (live) setPage(found); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, mcpUrl, listId, run.id, run.done, open]);
  const more = async () => {
    if (page === null) return;
    try {
      const next = await api.placesReleaseItems(mcpUrl, listId, { run: run.id, from: page.items.length });
      setPage({ items: [...page.items, ...next.items], all: next.all });
    } catch { setFailed(true); }
  };
  const sub = [s.items(count(run.items, locale)), ...split(run.b2, run.drive), run.both > 0 ? s.both(count(run.both, locale)) : null, progress && !run.left_out ? s.handled(count(run.done, locale), count(run.items, locale)) : null].filter(Boolean).join(' · ');
  return (
    <li className={`rel-run ${open ? 'is-open' : ''} ${run.left_out || (pickable && !picked) ? 'is-out' : ''}`}>
      <div className={`rel-line ${pickable ? '' : 'no-pick'}`} onClick={() => setOpen(!open)}>
        {pickable && <span className="rel-pick" onClick={(event) => event.stopPropagation()}><Check checked={picked} label={s.pickRun(run.path)} onChange={(on) => onPick(group, run.id, on)} /></span>}
        <span className="rel-name"><span className="rel-title"><Path text={run.path} />{!pickable && run.left_out && <span className="rel-tag is-kept">{s.leftOut}</span>}</span><small>{sub}</small></span>
        <span className="rel-size">{bytesText(run.bytes)}</span>
        <FoldArrow open={open} label={s.openRun(run.path)} onToggle={() => undefined} />
      </div>
      <Fold open={open}>
        <div className="rel-run-more">
          <dl className="rel-said">
            <Said label={s.what} said={run.what} s={s} />
            <Said label={s.stays} said={run.stays} s={s} />
            <Said label={s.rebuild} said={run.rebuild} s={s} />
            <Said label={s.evidence} said={run.evidence} s={s} />
          </dl>
          {page === null ? <p className="cloud-fold-empty">{failed ? s.readFailed : '…'}</p> : (
            <div className="rel-items">
              <ScrollArea label={s.itemsOf(run.path)}>
                <ul>{page.items.map((one) => <ItemRow key={one.path} one={one} under={run.path} s={s} locale={locale} />)}</ul>
                {page.all > page.items.length && (
                  <p className="rel-items-more">
                    <span>{s.shown(count(page.items.length, locale), count(page.all, locale))}</span>
                    <ActionButton className="btn btn-sm btn-quiet" onAction={more}>{s.showMore(count(Math.min(200, page.all - page.items.length), locale))}</ActionButton>
                    {failed && <span role="alert">{s.readFailed}</span>}
                  </p>
                )}
              </ScrollArea>
            </div>
          )}
        </div>
      </Fold>
    </li>
  );
});

/** One group, by paper and kind: how much it is against the largest, and its runs when opened. */
const GroupRow = memo(function GroupRow({ listId, mcpUrl, group, most, pickable, out, progress, onGroup, onRun, s, locale }: {
  listId: string; mcpUrl: string; group: ReleaseGroup; /** The bytes of the largest group. */ most: number; pickable: boolean; /** The runs left out of it. */ out: ReadonlySet<string>; progress: boolean;
  onGroup: (group: string, on: boolean) => void; onRun: (group: string, run: string, on: boolean) => void; s: ReleaseText; locale: string;
}) {
  const [open, setOpen] = useState(false);
  const kind = group.kind ?? s.noKind;
  const name = `${group.paper ?? s.noPaper} ${kind}`;
  const none = pickable ? out.size >= group.runs.length : group.left_out;
  const sub = [s.items(count(group.items, locale)), ...split(group.b2, group.drive), group.both > 0 ? s.both(count(group.both, locale)) : null].filter(Boolean).join(' · ');
  const runs = <ul className="rel-runs">{group.runs.map((run) => <RunRow key={run.id} listId={listId} mcpUrl={mcpUrl} group={group.id} run={run} pickable={pickable} picked={!out.has(run.id)} progress={progress} onPick={onRun} s={s} locale={locale} />)}</ul>;
  return (
    <li className={`rel-group ${open ? 'is-open' : ''} ${none ? 'is-out' : ''}`}>
      <div className={`rel-line rel-group-line ${pickable ? '' : 'no-pick'}`} onClick={() => setOpen(!open)}>
        {pickable && <span className="rel-pick" onClick={(event) => event.stopPropagation()}><Check checked={out.size === 0} mixed={out.size > 0 && !none} label={s.pickGroup(name)} onChange={(on) => onGroup(group.id, on)} /></span>}
        <span className="rel-name">
          <b title={kind}><span className="rel-tag">{group.paper ?? s.noPaper}</span><span className="rel-kind">{kind}</span>{!pickable && group.left_out && <span className="rel-tag is-kept">{s.leftOut}</span>}</b>
          <small>{sub}</small>
        </span>
        <span className="rel-size">{bytesText(group.bytes)}</span>
        <FoldArrow open={open} label={s.openGroup(name)} onToggle={() => undefined} />
        <span className="rel-bar" aria-hidden="true">
          <i className="is-b2" style={{ width: `${most === 0 ? 0 : (group.b2.bytes / most) * 100}%` }} />
          <i className="is-drive" style={{ width: `${most === 0 ? 0 : (group.drive.bytes / most) * 100}%` }} />
        </span>
      </div>
      <Fold open={open}>
        <div className="rel-group-more">
          {group.unsaid > 0 && <p className="rel-note is-warn"><Icon name="alert" size={13} />{s.unsaid(count(group.unsaid, locale))}</p>}
          {group.runs.length > RUNS_FREE ? <ScrollArea label={s.runsOf(name)}>{runs}</ScrollArea> : runs}
        </div>
      </Fold>
    </li>
  );
});

/** Why some items are no part of a list, or stayed when it was cleared: by reason, with the first paths. */
function Whys({ title, hint, whys, s, locale }: { title: string; hint: string; whys: ReleaseWhy[]; s: ReleaseText; locale: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`rel-whys ${open ? 'is-open' : ''}`}>
      <button type="button" className="rel-whys-head" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="down" size={13} />{title}</button>
      <Fold open={open}>
        <p className="rel-whys-hint">{hint}</p>
        <ul>
          {whys.map((one) => {
            const why = reasonOf(one.code, one.why, s);
            return (
              <li key={one.code}>
                <span className="rel-why-head"><b>{why.text}</b><small>{s.items(count(one.items, locale))}{one.bytes > 0 ? ` · ${bytesText(one.bytes)}` : ''}</small></span>
                {why.fact !== null && <small className="rel-why-fact">{why.fact}</small>}
                {one.first.map((path) => <Path key={path} text={path.replace(STORE, '')} title={path} />)}
              </li>
            );
          })}
        </ul>
      </Fold>
    </div>
  );
}

type Asking = 'approve' | 'reject' | 'undo' | 'start' | 'stop' | null;

/** One list: who asks for what, and under it the groups, what stays out, and the operator's answer. */
function ListRow({ brief, mcpUrl, openFirst, onState }: { brief: ReleaseBrief; mcpUrl: string; openFirst: boolean; onState: () => Promise<unknown> }) {
  const { api, notify } = useConsole();
  const { t, locale: language } = useI18n();
  const s = releaseText[language];
  const locale = t.dateLocale;
  const [open, setOpen] = useState(openFirst);
  const [list, setList] = useState<ReleaseList | null>(null);
  const [failed, setFailed] = useState(false);
  const [again, setAgain] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking>(null);
  const [reason, setReason] = useState('');
  // The runs left out, by group; a group that is not named goes whole.
  const [out, setOut] = useState<Record<string, ReadonlySet<string>>>({});
  const data: ReleaseBrief = list ?? brief;
  const id = brief.id;

  // Read when it is opened, and again when the page's state says that it changed since.
  const read = useRef('');
  read.current = list === null ? '' : signature(list);
  const said = signature(brief);
  useEffect(() => {
    if (read.current === said) return undefined;
    if (!open) { setList(null); return undefined; }
    let live = true;
    api.placesReleaseGet(mcpUrl, id).then((next) => { if (live) { setList(next); setFailed(false); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, mcpUrl, id, open, said, again]);

  // While it is cleared and can be seen, it is read every three seconds; at its end the page is read anew.
  const row = useRef<HTMLLIElement>(null);
  const seen = useRef(true);
  useEffect(() => {
    if (row.current === null || typeof IntersectionObserver !== 'function') return undefined;
    const watch = new IntersectionObserver(([entry]) => { seen.current = entry.isIntersecting; });
    watch.observe(row.current);
    return () => watch.disconnect();
  }, []);
  const clearing = data.state === 'clearing';
  useEffect(() => {
    if (!clearing) return undefined;
    let live = true;
    const timer = window.setInterval(() => {
      if (document.hidden || !seen.current) return;
      api.placesReleaseGet(mcpUrl, id).then((next) => { if (live) setList(next); }, () => undefined);
    }, 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl, id, clearing]);
  const was = useRef(clearing);
  useEffect(() => {
    if (was.current && !clearing) {
      if (data.state === 'done') notify('ok', s.saidDone(bytesText(data.removed.bytes), count(data.removed.items, locale)));
      void onState();
    }
    was.current = clearing;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearing]);

  const groups = list?.groups;
  const held = useRef<ReleaseGroup[]>([]);
  held.current = groups ?? [];
  const pickGroup = useCallback((group: string, on: boolean) => setOut((before) => {
    const next = { ...before };
    if (on) delete next[group]; else next[group] = new Set(held.current.find((one) => one.id === group)?.runs.map((run) => run.id) ?? []);
    return next;
  }), []);
  const pickRun = useCallback((group: string, run: string, on: boolean) => setOut((before) => {
    const mine = new Set(before[group] ?? []);
    if (on) mine.delete(run); else mine.add(run);
    const next = { ...before };
    if (mine.size === 0) delete next[group]; else next[group] = mine;
    return next;
  }), []);
  const most = useMemo(() => (groups ?? []).reduce((top, one) => Math.max(top, one.bytes), 0), [groups]);
  // What is ticked: items and bytes, by store.
  const picked = useMemo(() => {
    const sum = { items: 0, bytes: 0, b2: 0, drive: 0, all: 0 };
    for (const group of groups ?? []) for (const run of group.runs) {
      sum.all += run.items;
      if (out[group.id]?.has(run.id)) continue;
      sum.items += run.items; sum.bytes += run.bytes; sum.b2 += run.b2.bytes; sum.drive += run.drive.bytes;
    }
    return sum;
  }, [groups, out]);
  // By store, without what the operator left out: all that goes by the list.
  const going = useMemo(() => {
    const sum = { b2: 0, drive: 0, both: 0, unsaid: 0 };
    for (const group of groups ?? []) for (const run of group.runs) {
      if (run.left_out) continue;
      sum.b2 += run.b2.bytes; sum.drive += run.drive.bytes; sum.both += run.both; sum.unsaid += run.unsaid;
    }
    return sum;
  }, [groups]);

  const act = async (body: { act: 'grant' | 'refuse' | 'start' | 'stop'; except?: string[]; reason?: string }, done: string) => {
    setError(null);
    try {
      setList(await api.placesReleaseDecide(mcpUrl, { id, ...body }));
      setAsking(null);
      setReason('');
      notify('ok', done);
      void onState();
      // After a stop the batch under way still ends: what went with it is read a little later.
      if (body.act === 'stop') for (const wait of [3000, 9000]) window.setTimeout(() => { if (row.current !== null) api.placesReleaseGet(mcpUrl, id).then(setList, () => undefined); }, wait);
    } catch (fault) {
      const code = fault instanceof ApiError ? fault.code : '';
      setError(s.faults[code] ?? (fault instanceof Error && fault.message !== '' ? fault.message : s.readFailed));
      setAsking(null);
      // What the service holds now is shown under the words.
      api.placesReleaseGet(mcpUrl, id).then(setList, () => undefined);
      void onState();
    }
  };
  const approve = () => act({ act: 'grant', except: (groups ?? []).flatMap((group) => { const mine = out[group.id]; return mine === undefined || mine.size === 0 ? [] : mine.size >= group.runs.length ? [group.id] : [...mine]; }) }, s.saidApproved);
  const reject = () => act({ act: 'refuse', ...(reason.trim() === '' ? {} : { reason: reason.trim() }) }, s.saidRejected);

  const over = isOver(data);
  const halted = data.state === 'approved' && data.halt !== undefined;
  const handled = data.removed.items + data.gone.items + data.stays.items;
  const toClear = data.asked.items - data.left_out.items;
  // The page's state says the stores of all that was asked for; with groups left out, the list itself says what goes.
  const stores = data.left_out.items === 0 ? { b2: data.b2.bytes, drive: data.drive.bytes } : groups === undefined ? null : going;
  const until = data.until === undefined ? '' : new Date(data.until).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  const mark: ReactNode = data.state === 'waiting' ? <Pill tone="warn">{s.states.waiting}</Pill>
    : halted ? <Pill tone="warn">{s.states.halted}</Pill>
    : data.state === 'approved' ? <Pill tone="ok">{s.approvedUntil(until)}</Pill>
    : data.state === 'clearing' ? <Pill tone="info">{s.clearingShort(count(handled, locale), count(toClear, locale))}</Pill>
    : <span className="rel-over-state">{data.state === 'done' ? s.doneShort(bytesText(data.removed.bytes), count(data.removed.items, locale)) : data.stopped === true && data.removed.items > 0 ? s.states.stopped : s.states[data.state]}</span>;
  const error_ = error !== null && <p className="rel-error" role="alert"><Icon name="alert" size={13} />{error}</p>;
  const goes = (b2: number, drive: number) => [b2 > 0 ? s.confirmB2(bytesText(b2)) : null, drive > 0 ? s.confirmDrive(bytesText(drive)) : null].filter(Boolean).join(s.confirmJoin) + s.confirmEnd;
  const confirmText = goes(picked.b2, picked.drive);

  return (
    <li ref={row} className={`rel-list ${open ? 'is-open' : ''} ${over ? 'is-over' : ''}`}>
      <div className="rel-head" onClick={() => setOpen(!open)}>
        <span className="rel-head-main">
          <span className="rel-head-who"><b>{data.by}</b><time title={formatFullTime(data.at, locale)}>{formatTime(data.at, locale)}</time>{over && !open && <span className="rel-reason is-line" title={data.reason}>{data.reason}</span>}{mark}</span>
          {!over && <span className="rel-reason" title={data.reason}>{data.reason}</span>}
          {!over && (
            <span className="rel-total">
              <strong>{bytesText(data.asked.bytes - data.left_out.bytes)}</strong><span>{s.items(count(toClear, locale))}</span>
              {stores !== null && stores.b2 > 0 && <span className="rel-key is-b2">B2 {bytesText(stores.b2)}</span>}
              {stores !== null && stores.drive > 0 && <span className="rel-key is-drive">Drive {bytesText(stores.drive)}</span>}
              {data.left_out.items > 0 && <span>{s.doneKept(count(data.left_out.items, locale))}</span>}
            </span>
          )}
        </span>
        <FoldArrow open={open} label={open ? t.folders.fold(s.listOf(data.by)) : t.folders.unfold(s.listOf(data.by))} onToggle={() => undefined} />
      </div>
      <Fold open={open}>
        <div className="rel-body">
          {over && <p className="rel-reason is-whole">{data.reason}</p>}
          {data.answer !== undefined && data.answer !== '' && <p className="rel-answer">{s.answer(data.answer)}</p>}

          {data.state === 'approved' && (
            <div className="rel-status">
              {halted && <p className="rel-note is-warn"><Icon name="alert" size={13} /><span><b>{s.halted}</b>{s.halts[data.halt_code ?? ''] ?? data.halt}{s.halts[data.halt_code ?? ''] !== undefined && <small>{data.halt}</small>}</span></p>}
              <p className="rel-status-text">
                {s.approvedLine(until)}{s.gap}{handled > 0 ? `${s.left(count(data.waiting.items, locale), bytesText(data.waiting.bytes))}${s.confirmEnd}${s.gap}` : ''}{s.approvedTold}
              </p>
              {asking === 'undo' ? (
                <div className="rel-ask" role="group" aria-label={s.undo}>
                  <p>{s.undoAsk}</p>
                  <span className="rel-acts"><button type="button" className="btn btn-sm btn-quiet" autoFocus onClick={() => setAsking(null)}>{t.common.cancel}</button><ActionButton className="btn btn-sm btn-primary" onAction={() => act({ act: 'stop' }, s.saidUndone)}>{s.confirmUndo}</ActionButton></span>
                </div>
              ) : asking === 'start' ? (
                <div className="rel-ask is-slide" role="group" aria-label={halted ? s.goOn : s.start}>
                  <p>{goes(data.due.b2.bytes, data.due.drive.bytes)}</p>
                  <span className="rel-acts"><button type="button" className="btn btn-sm btn-quiet" autoFocus onClick={() => setAsking(null)}>{t.common.cancel}</button><SlideConfirm label={s.slideStart} plain={halted ? s.goOn : s.start} onConfirm={() => act({ act: 'start' }, s.saidStarted)} /></span>
                </div>
              ) : (
                <span className="rel-acts"><button type="button" className="btn btn-sm" onClick={() => { setError(null); setAsking('undo'); }}>{s.undo}</button><button type="button" className="btn btn-sm btn-primary" disabled={list === null} onClick={() => { setError(null); setAsking('start'); }}>{halted ? s.goOn : s.start}</button></span>
              )}
              {error_}
            </div>
          )}

          {data.state === 'clearing' && (
            <div className="rel-status">
              <div className="rel-progress"><Progress text={s.clearing(count(handled, locale), count(toClear, locale))} note={s.freed(bytesText(data.removed.bytes))} done={handled} of={toClear} /></div>
              {asking === 'stop' ? (
                <div className="rel-ask" role="group" aria-label={s.stop}>
                  <p>{s.stopAsk}</p>
                  <span className="rel-acts"><button type="button" className="btn btn-sm btn-quiet" autoFocus onClick={() => setAsking(null)}>{t.common.cancel}</button><ActionButton className="btn btn-sm btn-primary" onAction={() => act({ act: 'stop' }, s.saidStopped)}>{s.confirmStop}</ActionButton></span>
                </div>
              ) : (
                <div className="rel-ask">
                  <p className="rel-status-text">{s.clearingNote}</p>
                  <span className="rel-acts"><button type="button" className="btn btn-sm" onClick={() => { setError(null); setAsking('stop'); }}>{s.stop}</button></span>
                </div>
              )}
              {error_}
            </div>
          )}

          {over && (data.removed.items > 0 || data.state === 'done') && (
            <p className="rel-outcome">
              <Icon name="check" size={14} />
              {[s.doneLine(bytesText(data.removed.bytes), count(data.removed.items, locale)), data.gone.items > 0 ? s.doneGone(count(data.gone.items, locale)) : null, data.stays.items > 0 ? s.doneStays(count(data.stays.items, locale)) : null, data.left_out.items > 0 ? s.doneKept(count(data.left_out.items, locale)) : null].filter(Boolean).join(' · ')}
            </p>
          )}

          {list === null ? (
            <p className="cloud-fold-empty rel-wait">{failed ? <>{s.readFailed} <button type="button" className="link" onClick={() => { setFailed(false); setAgain(again + 1); }}>{s.retry}</button></> : t.folders.loading}</p>
          ) : (
            <>
              {!over && (
                <ul className="rel-facts">
                  {going.unsaid > 0 ? <li className="is-warn"><Icon name="alert" size={13} />{s.factUnsaid(count(going.unsaid, locale))}</li> : <li><Icon name="check" size={13} />{s.factSaid}</li>}
                  {going.both > 0 && <li><Icon name="copy" size={13} />{s.factBoth(count(going.both, locale))}</li>}
                  <li><Icon name="lock" size={13} />{data.guarded.items > 0 ? s.factGuarded(count(data.guarded.items, locale)) : s.factOutside}</li>
                </ul>
              )}
              <div className="rel-groups-head">
                <h3>{s.groups(list.groups.length)}</h3>
                {data.state === 'waiting' && (
                  <span>
                    <button type="button" className="link" disabled={picked.items === picked.all} onClick={() => setOut({})}>{s.all}</button>
                    <button type="button" className="link" disabled={picked.items === 0} onClick={() => setOut(Object.fromEntries(list.groups.map((group) => [group.id, new Set(group.runs.map((run) => run.id))])))}>{s.none}</button>
                  </span>
                )}
              </div>
              <ul className="rel-groups">
                {list.groups.map((group) => <GroupRow key={group.id} listId={id} mcpUrl={mcpUrl} group={group} most={most} pickable={data.state === 'waiting'} out={out[group.id] ?? NO_RUNS} progress={data.state === 'clearing' || handled > 0} onGroup={pickGroup} onRun={pickRun} s={s} locale={locale} />)}
              </ul>
              {list.stayed.length > 0 && <Whys title={s.stayed(count(data.stays.items, locale))} hint={s.stayedHint} whys={list.stayed} s={s} locale={locale} />}
              {list.refusals.length > 0 && <Whys title={s.refusals(count(data.refused.items, locale))} hint={s.refusalsHint} whys={list.refusals} s={s} locale={locale} />}

              {data.state === 'waiting' && (
                <div className={`rel-foot ${asking !== null ? 'is-asking' : ''}`}>
                  {error_}
                  {asking === 'approve' ? (
                    <div className="rel-ask" role="group" aria-label={s.approve}>
                      <p><b>{s.picked(count(picked.items, locale), bytesText(picked.bytes))}</b>{confirmText}{picked.all > picked.items ? `${s.gap}${s.confirmKept(count(picked.all - picked.items, locale))}` : ''}</p>
                      <span className="rel-acts"><button type="button" className="btn btn-quiet" autoFocus onClick={() => setAsking(null)}>{t.common.cancel}</button><ActionButton className="btn btn-primary" onAction={approve}>{s.confirmApprove}</ActionButton></span>
                    </div>
                  ) : asking === 'reject' ? (
                    <div className="rel-ask" role="group" aria-label={s.reject}>
                      <input autoFocus value={reason} maxLength={300} placeholder={s.rejectWhy} aria-label={s.rejectWhy} onChange={(event) => setReason(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void reject(); if (event.key === 'Escape') setAsking(null); }} />
                      <span className="rel-acts"><button type="button" className="btn btn-quiet" onClick={() => setAsking(null)}>{t.common.cancel}</button><ActionButton className="btn" onAction={reject}>{s.confirmReject}</ActionButton></span>
                    </div>
                  ) : (
                    <div className="rel-ask">
                      <p className="rel-picked" role="status">
                        {picked.items === 0 ? s.pickedNone : <><b>{s.picked(count(picked.items, locale), bytesText(picked.bytes))}</b>{[picked.b2 > 0 ? `B2 ${bytesText(picked.b2)}` : null, picked.drive > 0 ? `Drive ${bytesText(picked.drive)}` : null].filter(Boolean).join(' · ')}</>}
                      </p>
                      <span className="rel-acts">
                        <button type="button" className="btn" onClick={() => { setError(null); setReason(''); setAsking('reject'); }}>{s.reject}</button>
                        <button type="button" className="btn btn-primary" disabled={picked.items === 0} onClick={() => { setError(null); setAsking('approve'); }}>{s.approve}</button>
                      </span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </Fold>
    </li>
  );
}

/** The card: lists that wait or are under way, then those that are over, a line each. */
export function Releases({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: () => Promise<unknown> }) {
  const { locale } = useI18n();
  const s = releaseText[locale];
  const [earlier, setEarlier] = useState(false);
  const all = state.releases ?? [];
  if (all.length === 0) return null;
  const live = all.filter((one) => !isOver(one));
  const past = all.filter(isOver);
  const waiting = all.filter((one) => one.state === 'waiting').length;
  // Of those that are over the two newest stand here; the rest waits behind a fold.
  const shown = [...live, ...(earlier ? past : past.slice(0, 2))];
  return (
    <FoldCard id="releases" name={s.card} pill={waiting > 0 ? <Pill tone="warn">{s.waitingCount(waiting)}</Pill> : undefined}>
      <ul className="rel-lists">
        {shown.map((one) => <ListRow key={one.id} brief={one} mcpUrl={mcpUrl} openFirst={live.length === 1 && live[0].id === one.id} onState={onState} />)}
      </ul>
      {past.length > 2 && <button type="button" className="link who-all rel-earlier" aria-expanded={earlier} onClick={() => setEarlier(!earlier)}>{earlier ? s.earlierFold : s.earlier(past.length - 2)}</button>}
    </FoldCard>
  );
}
