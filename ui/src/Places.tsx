// Folders and cleanup: what waits for the operator, every project's working folders with their size and
// owner, and the rules the register keeps. What is approved here is looked at again before it goes.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { PlaceClearing, PlaceDetail, PlaceOne, PlaceRow, PlacesState, PlaceResult, PlaceRuleMode } from './api';
import { Dialog, useConsole } from './App';
import { isOld, useCached } from './cached';
import { CloudFolds, CloudProvider, CloudSpark, CloudTile, type CloudFold } from './CloudParts';
import { OldOnes } from './PlacesOld';
import { Opened, Requests } from './PlacesConfig';
import { Releases } from './PlacesRelease';
import { FollowContext, useFollowed } from './PlacesFollow';
import { Check, Fold, FoldArrow, FoldCard, Progress, ScrollArea, SlideDialog, gbText, tail, useFolded } from './PlacesKit';
import { Activity, PlaceSettings, Room, Todo, type SetTab } from './PlacesParts';
import { Scope } from './PlacesScope';
import { placeReason } from './placeReasons';
import { ActionButton, Icon, MoreButton, Pill, Switch, formatFullTime, formatTime } from './format';
import { useI18n, type Messages } from './i18n';

const STATE_TONE: Record<string, string> = { open: 'ok', closed: 'muted', asking: 'warn', cleaning: 'warn', kept: 'info', removed: 'muted' };

const sum = (rows: PlaceRow[]) => rows.reduce((total, row) => total + (row.gb ?? 0), 0);

/** The modes of a rule, from the mildest: the order they are offered in. */
const MODE_ORDER: PlaceRuleMode[] = ['off', 'record', 'warn', 'deny'];

/** Where a folder came from and what was done with it. */
function History({ place, mcpUrl }: { place: string; mcpUrl: string }) {
  const { api } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [one, setOne] = useState<PlaceOne | null | 'failed'>(null);
  const [detail, setDetail] = useState<PlaceDetail | null>(null);
  useEffect(() => {
    let live = true;
    api.place(mcpUrl, place).then((found) => live && setOne(found), () => live && setOne('failed'));
    // What it holds is read from the disk, which takes a moment; without it the rest still stands.
    api.placeDetail(mcpUrl, place).then((found) => live && setDetail(found), () => undefined);
    return () => { live = false; };
  }, [api, mcpUrl, place]);
  if (one === null) return <p className="cloud-fold-empty">{t.console.loading}</p>;
  if (one === 'failed') return <p className="cloud-fold-empty">{s.readFailed}</p>;
  return (
    <div className="place-history">
      <div className="thunder-detail-grid">
        <span className="place-path">{s.path}<b className="mono">{one.path}</b></span>
        <span>{s.kind}<b>{s.kinds[one.kind] ?? one.kind}</b></span>
        <span>{s.owner}<b>{one.owner ?? s.nobody}</b></span>
        <span>{s.made}<b>{formatFullTime(one.created_at, t.dateLocale)}</b></span>
        <span>{s.until}<b>{one.expires_at ? formatFullTime(one.expires_at, t.dateLocale) : '—'}</b></span>
        {one.purpose && <span>{s.purpose}<b>{one.purpose}</b></span>}
        {one.superseded_by && <span>{s.supersededBy}<b className="mono">{one.superseded_by}</b></span>}
      </div>
      {detail !== null && <Holds detail={detail} />}
      {one.log.length > 0 && (
        <ol className="place-log">
          {one.log.map((entry) => (
            <li key={`${entry.at}${entry.action}`}>
              <time title={formatFullTime(entry.at, t.dateLocale)}>{formatTime(entry.at, t.dateLocale)}</time>
              <b>{s.actions[entry.action] ?? entry.action}</b>
              <span lang="en">{[entry.by, entry.detail?.reason ?? entry.detail?.note, entry.detail?.plan].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** What a folder holds, part by part, who wrote in it lately, and what guards it. */
function Holds({ detail }: { detail: PlaceDetail }) {
  const { t } = useI18n();
  const s = t.places;
  const top = Math.max(0.001, ...detail.parts.map((one) => one.gb));
  return (
    <div className="place-holds">
      {detail.protected !== null && <p className="place-guarded"><Icon name="lock" size={13} />{s.guardedAs(s.levels[detail.protected.level] ?? detail.protected.level)}</p>}
      {detail.keep.length > 0 && <p className="muted small">{s.keepsSaid(detail.keep.join(', '))}</p>}
      {detail.parts.length > 0 && <section><h4>{s.holds}</h4><ul className="place-parts">{detail.parts.slice(0, 10).map((one) => <li key={one.name}><span className="mono" title={one.name}>{one.name === '' ? s.looseFiles : one.name}</span><span className="room-bar" aria-hidden="true"><i style={{ width: `${(one.gb / top) * 100}%` }} /></span><b>{one.more ? '≥ ' : ''}{gbText(one.gb)}</b><small>{t.b2.files(one.files.toLocaleString(t.dateLocale))}</small></li>)}</ul></section>}
      {detail.writers.length > 0 && <section><h4>{s.wroteHere}</h4><ul className="place-writers">{detail.writers.map((one) => <li key={one.id}><b>{one.window ?? one.session?.slice(0, 8) ?? one.id}</b><span>{[s.calls(one.writes + one.makes + one.removes + one.moves + one.runs), one.removes > 0 ? s.removedIn(one.removes) : null, one.subs > 0 ? s.withSubs(one.subs) : null].filter(Boolean).join(' · ')}</span><time title={formatFullTime(one.last, t.dateLocale)}>{formatTime(one.last, t.dateLocale)}</time></li>)}</ul></section>}
      {detail.children.length > 0 && <section><h4>{s.below}</h4><ul className="place-writers">{detail.children.map((one) => <li key={one.place}><b className="mono" title={one.path}>{tail(one.path)}</b><span>{one.purpose ?? s.kinds[one.kind] ?? one.kind}</span><time>{gbText(one.gb)}</time></li>)}</ul></section>}
    </div>
  );
}

/** One folder: its end, size, owner and state in one line; where it came from behind "...". */
function PlaceLine({ row, mcpUrl, picked, onPick, doing, children }: { row: PlaceRow; mcpUrl: string; picked?: boolean; onPick?: (on: boolean) => void; /** What is being done with it in the background, in place of a choice. */ doing?: { state: string; text: string }; children?: ReactNode }) {
  const { t } = useI18n();
  const s = t.places;
  const [open, setOpen] = useState(false);
  const late = row.expires_at !== null && Date.parse(row.expires_at) < Date.now() && !row.from_before;
  return (
    <li className={`place-row ${open ? 'is-open' : ''} ${doing !== undefined ? `is-doing is-${doing.state}` : ''}`}>
      <div className={`place-line ${onPick !== undefined ? 'has-check' : ''}`}>
        {onPick !== undefined && <Check checked={picked === true && doing === undefined} disabled={doing !== undefined} label={s.pick(row.path)} onChange={onPick} />}
        <span className="place-name">
          <b className="mono" title={row.path}>{tail(row.path)}</b>
          <small>{[row.owner ?? s.nobody, row.purpose, row.from_before ? s.fromBefore : null].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="place-size">{gbText(row.gb)}<small>{row.files === null ? s.notMeasured : t.b2.files(row.files.toLocaleString(t.dateLocale))}</small></span>
        <span className="place-state"><Pill tone={late ? 'warn' : STATE_TONE[row.state] ?? 'muted'}>{late ? s.overdue : s.states[row.state] ?? row.state}</Pill></span>
        {doing !== undefined && <span className={`place-doing is-${doing.state}`} role="status">{doing.state === 'current' ? <i className="place-spin" aria-hidden="true" /> : ['removed', 'gone', 'kept'].includes(doing.state) ? <Icon name="check" size={13} /> : null}{doing.text}</span>}
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={s.more(row.path)} />
      </div>
      {children}
      <Fold open={open}><History place={row.place} mcpUrl={mcpUrl} /></Fold>
    </li>
  );
}

/** Why a folder waits: the service's own reasons, two of them until more are asked for, then who asked and the written list. */
function Why({ row, onList }: { row: PlaceRow; onList: (plan: string) => void }) {
  const { t } = useI18n();
  const s = t.places;
  const [all, setAll] = useState(false);
  const ask = row.ask!;
  const rest = ask.why.length - 2;
  return (
    <div className="place-why">
      {ask.why.length > 0 && <ul>{(all ? ask.why : ask.why.slice(0, 2)).map((why) => <li key={why}>{placeReason(why, t.dateLocale)}</li>)}</ul>}
      <p>
        <span>{s.askedBy(ask.by, formatTime(ask.at, t.dateLocale))}</span>
        {rest > 0 && <button type="button" className="link" aria-expanded={all} onClick={() => setAll((value) => !value)}>{all ? s.whyLess : s.whyMore(rest)}</button>}
        {ask.page !== undefined && <button type="button" className="link" onClick={() => onList(ask.plan_id)}>{s.seeList}</button>}
      </p>
    </div>
  );
}

/** What a decision came to, folder by folder where something stayed. */
function outcome(results: PlaceResult[], t: Messages): { tone: 'ok' | 'danger'; text: string } {
  const s = t.places;
  const gone = results.filter((one) => one.state === 'removed' || one.state === 'gone').length;
  const kept = results.filter((one) => one.state === 'kept').length;
  const stays = results.filter((one) => !['removed', 'gone', 'kept'].includes(one.state));
  const parts = [gone > 0 ? s.didRemove(gone) : null, kept > 0 ? s.didKeep(kept) : null, stays.length > 0 ? s.didStay(stays.length, stays[0].holds?.[0] === undefined ? '' : placeReason(stays[0].holds[0], t.dateLocale)) : null].filter(Boolean);
  return { tone: stays.length > 0 ? 'danger' : 'ok', text: parts.join(' · ') };
}

/** Of two readings of the work in the background, the later one. */
function later(left: PlaceClearing | null, right: PlaceClearing | null): PlaceClearing | null {
  if (left === null || right === null) return left ?? right;
  const [a, b] = [Date.parse(left.at), Date.parse(right.at)];
  if (a !== b) return a > b ? left : right;
  return right.over || right.done >= left.done ? right : left;
}

/** The folders of one project among those that wait: chosen together, folded together. */
function AskGroup({ id, name, rows, chosen, free, onPick, children }: { id: string; name: string; rows: PlaceRow[]; chosen: number; free: PlaceRow[]; onPick: (on: boolean) => void; children: ReactNode }) {
  const { t } = useI18n();
  const s = t.places;
  const [folded, setFolded] = useFolded(`asking.${id}`);
  return (
    <li className={`ask-group ${folded ? 'is-folded' : ''}`}>
      <div className="ask-group-head">
        <Check checked={free.length > 0 && chosen === free.length} mixed={chosen > 0 && chosen < free.length} disabled={free.length === 0} label={t.folders.pickGroup(name)} onChange={onPick} />
        <button type="button" aria-expanded={!folded} onClick={() => setFolded(!folded)}><b>{name}</b><span>{s.count(rows.length, gbText(sum(rows)))}</span></button>
        <FoldArrow open={!folded} label={folded ? t.folders.unfold(name) : t.folders.fold(name)} onToggle={() => setFolded(!folded)} />
      </div>
      <Fold open={!folded}><ul className="place-rows">{children}</ul></Fold>
    </li>
  );
}

/**
 * What only the operator may let go: why, the written list where it is big, and one decision for as
 * many as are picked. A removal goes on in the background: the page stays free, each row says how it went.
 */
function Asking({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: () => Promise<unknown> }) {
  const { api, run, notify } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const f = t.folders;
  const [picked, setPicked] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [page, setPage] = useState<{ page: string; list: string } | null>(null);
  const [clearing, setClearing] = useState<PlaceClearing | null>(state.clearing ?? null);
  useEffect(() => { setClearing((old) => later(old, state.clearing ?? null)); }, [state.clearing]);
  const running = clearing !== null && !clearing.over;
  // Asked again only while it runs: every second, and not while the page is out of sight.
  useEffect(() => {
    if (!running) return undefined;
    let live = true;
    const timer = window.setInterval(() => {
      if (!document.hidden) void api.placesClearing(mcpUrl).then((got) => { if (live) setClearing((old) => (got.clearing === null ? (old === null ? null : { ...old, over: true }) : later(old, got.clearing))); }, () => undefined);
    }, 1000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl, running]);
  const was = useRef(running);
  useEffect(() => {
    if (was.current && !running && clearing !== null) { const said = outcome(clearing.results, t); notify(said.tone, said.text); void onState(); }
    was.current = running;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);
  const rows = state.asking;
  // How each folder of the order stands: waiting for its turn, being removed, or what became of it.
  const doing = new Map<string, { state: string; text: string; holds: string[] }>();
  if (clearing !== null) {
    if (running) for (const id of clearing.waiting) doing.set(id, { state: 'waiting', text: f.doing.waiting, holds: [] });
    for (const one of clearing.results) doing.set(one.place, { state: one.state, text: f.doing[one.state] ?? f.doing.stays, holds: one.holds ?? [] });
    // Some of them are done side by side.
    if (running) for (const now of rows.filter((row) => clearing.now?.includes(row.place) ?? row.path === clearing.current)) doing.set(now.place, { state: 'current', text: f.doing.current, holds: [] });
  }
  const free = rows.filter((row) => !doing.has(row.place) || (!running && !['removed', 'gone'].includes(doing.get(row.place)!.state)));
  const chosen = free.filter((row) => picked.includes(row.place));
  const all = free.length > 0 && chosen.length === free.length;
  const body = () => ({
    places: chosen.map((row) => row.place),
    // What is approved is what stands here: a list made since then is shown first.
    plans: Object.fromEntries(chosen.flatMap((row) => (row.ask === undefined ? [] : [[row.place, row.ask.plan_id]]))),
  });
  const keep = async () => {
    const done = await run(() => api.placesDecide(mcpUrl, { ...body(), act: 'keep' }));
    if (done === undefined) return;
    const said = outcome(done.results, t);
    notify(said.tone, said.text);
    setPicked([]);
    await onState();
  };
  // The answer comes at once; the removal itself goes on while the page is used for other things.
  const clean = async () => {
    const got = await run(() => api.placesDecideLater(mcpUrl, { ...body(), act: 'clean' }));
    if (got === undefined) return false;
    setClearing(got.clearing);
    setPicked([]);
    return true;
  };
  const pick = (ids: string[], on: boolean) => setPicked((now) => (on ? [...new Set([...now, ...ids])] : now.filter((id) => !ids.includes(id))));
  const line = (row: PlaceRow) => {
    const how = doing.get(row.place);
    const shown = how !== undefined && (running || !['removed', 'gone', 'kept'].includes(how.state)) ? how : undefined;
    const busy = shown !== undefined && (running || ['removed', 'gone'].includes(shown.state));
    return (
      <PlaceLine key={row.place} row={row} mcpUrl={mcpUrl} picked={picked.includes(row.place)} onPick={(on) => pick([row.place], on)} doing={busy ? shown : undefined}>
        {shown !== undefined && shown.holds.length > 0 ? <p className="place-stayed"><b>{f.stayed}</b>{shown.holds.slice(0, 2).map((why) => placeReason(why, t.dateLocale)).join('；')}{shown.holds.length > 2 ? f.andWhy(shown.holds.length - 2) : ''}</p>
          : row.ask !== undefined && !busy && <Why row={row} onList={(plan) => void run(() => api.placesPage(mcpUrl, plan)).then((found) => found !== undefined && setPage(found))} />}
      </PlaceLine>
    );
  };
  const names = [...new Set(rows.map((row) => row.project ?? ''))];
  const grouped = rows.length >= 6 && names.length > 1;
  return (
    <FoldCard id="asking" name={s.asking} pill={rows.length > 0 ? <Pill tone="warn">{s.count(rows.length, gbText(sum(rows)))}</Pill> : undefined}>
      {rows.length === 0 ? <p className="cloud-empty place-clear"><Icon name="check" size={14} />{s.nothingAskedLong}</p> : (
        <>
          {/* What can be done stands here only once something is chosen: the bar is calm until then. */}
          <div className="place-bar" role="toolbar" aria-label={s.asking}>
            <label className="place-bar-all">
              <Check checked={all} mixed={chosen.length > 0 && !all} disabled={free.length === 0} label={all ? s.pickNone : s.pickAll(free.length)} onChange={(on) => setPicked(on ? free.map((row) => row.place) : [])} />
              <span>{chosen.length > 0 ? s.picked(chosen.length, gbText(sum(chosen))) : s.pickAll(free.length)}</span>
            </label>
            {chosen.length > 0 && (
              <>
                <ActionButton className="btn btn-sm bar-act" onAction={keep}>{s.keep}</ActionButton>
                <button type="button" className="btn btn-sm place-danger bar-act" onClick={() => setConfirming(true)}>{f.cleanThese(chosen.length, gbText(sum(chosen)))}</button>
              </>
            )}
          </div>
          {running && <Progress text={f.clearing(clearing.done, clearing.total)} note={clearing.current === null ? undefined : (clearing.now?.length ?? 0) > 1 ? f.clearingNow(clearing.now!.length) : tail(clearing.current)} done={clearing.done} of={clearing.total} />}
          <ScrollArea label={s.asking}>{grouped ? (
            <ul className="ask-groups">
              {names.map((name) => {
                const own = rows.filter((row) => (row.project ?? '') === name);
                const open = own.filter((row) => free.includes(row));
                return <AskGroup key={name} id={name} name={name === '' ? s.noProject : name} rows={own} free={open} chosen={open.filter((row) => picked.includes(row.place)).length} onPick={(on) => pick(open.map((row) => row.place), on)}>{own.map(line)}</AskGroup>;
              })}
            </ul>
          ) : <ul className="place-rows">{rows.map(line)}</ul>}</ScrollArea>
        </>
      )}
      {confirming && <SlideDialog title={s.cleanTitle(chosen.length)} message={f.cleanMessage(gbText(sum(chosen)))} slide={f.slideClean} plain={s.clean} onConfirm={clean} onClose={() => setConfirming(false)}>
        <ul className="place-confirm">{chosen.map((row) => <li key={row.place}><span className="mono">{row.path}</span><small>{gbText(row.gb)}</small></li>)}</ul>
      </SlideDialog>}
      {page !== null && <Dialog title={s.seeList} onClose={() => setPage(null)}><div className="form"><pre className="place-page">{page.page}</pre><p className="muted mono">{page.list}</p></div></Dialog>}
    </FoldCard>
  );
}

/** Every project with what it takes; its folders when opened. */
function Projects({ state, mcpUrl }: { state: PlacesState; mcpUrl: string }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const [open, setOpen] = useState<string | null>(null);
  // Kept for each project: one that shuts keeps its rows while it goes, one that opens again shows them at once.
  const [found, setFound] = useState<Record<string, { places: PlaceRow[]; more: boolean }>>({});
  const [before, setBefore] = useState(false);
  const show = async (project: string, withBefore: boolean) => {
    const got = (await run(() => api.placesList(mcpUrl, project, withBefore))) ?? { places: [], more: false };
    setFound((old) => ({ ...old, [project]: got }));
  };
  return (
    <FoldCard id="projects" name={s.byProject} pill={<Pill tone="muted">{s.projectCount(state.projects.length)}</Pill>}
      tools={<label className="cloud-switch place-switch">{s.showBefore}<Switch checked={before} label={s.showBefore} onChange={(next) => { setBefore(next); if (open !== null) void show(open, next); }} /></label>}>
      {state.projects.length === 0 ? <p className="cloud-empty">{s.noPlaces}</p> : (
        <ScrollArea label={s.byProject}><ul className="place-projects">
          {state.projects.map((project) => { const rows = found[project.project] ?? null; return (
            <li key={project.project} className={open === project.project ? 'is-open' : ''}>
              <button type="button" className="place-project" aria-expanded={open === project.project} onClick={() => { if (open === project.project) { setOpen(null); } else { setOpen(project.project); void show(project.project, before); } }}>
                <b>{project.project === '' ? s.noProject : project.project}</b>
                <span>{gbText(project.gb)}</span>
                <small>{[s.folders(project.places), project.open > 0 ? s.inUse(project.open) : null].filter(Boolean).join(' · ')}</small>
                <span className="place-flags">
                  {project.asking > 0 && <Pill tone="warn">{s.flagAsking(project.asking)}</Pill>}
                  {project.due > 0 && <Pill tone="warn">{s.flagDue(project.due)}</Pill>}
                  {project.unclaimed > 0 && <Pill tone="danger">{s.flagUnclaimed(project.unclaimed)}</Pill>}
                </span>
                <Icon name="down" size={14} />
              </button>
              <Fold open={open === project.project}>{rows === null ? <p className="cloud-fold-empty">{t.console.loading}</p> : rows.places.length === 0 ? <p className="cloud-fold-empty">{before ? s.noPlaces : s.onlyBefore}</p> : (
                <ul className="place-rows">
                  {rows.places.map((row) => <PlaceLine key={row.place} row={row} mcpUrl={mcpUrl} />)}
                  {rows.more && <li className="cloud-fold-note">{s.more500}</li>}
                </ul>
              )}</Fold>
            </li>
          ); })}
        </ul></ScrollArea>
      )}
    </FoldCard>
  );
}

/** Each rule with what it does when it is broken: note it, warn, refuse. */
function Rules({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: (next: PlacesState) => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const set = async (body: object) => { const next = await run(() => api.placesPolicy(mcpUrl, body), s.saved); if (next !== undefined) onState(next); };
  return (
    <div className={`place-rules ${state.rules.record_only ? 'is-resting' : ''}`}>
      {state.rules.all.map((rule) => {
        const count = state.refused.counts[rule];
        const name = s.ruleNames[rule] ?? rule;
        const mode = state.rules.modes[rule];
        // Eleven rules: each shows the mode it is in, and the others on a press. A rule says more only where it was met.
        return (
          <label key={rule} className={`place-rule ${mode === 'off' ? 'is-off' : ''}`}>
            <span><b>{name}</b>{count !== undefined && <small>{s.ruleCount(count.deny, count.warn + count.record, count.unsure)}</small>}</span>
            <select className="place-mode" aria-label={name} value={mode} onChange={(event) => void set({ rules: { [rule]: event.target.value } })}>
              {[...MODE_ORDER.filter((id) => state.rules.choices.includes(id)), ...state.rules.choices.filter((id) => !MODE_ORDER.includes(id))].map((id) => <option key={id} value={id}>{s.modes[id] ?? id}</option>)}
            </select>
          </label>
        );
      })}
    </div>
  );
}

export function PlacesView() {
  const { api, data, run, notify } = useConsole();
  const { t } = useI18n();
  const s = t.places;
  const mcpUrl = data.service.mcp_url;
  const read = useCached<PlacesState>(mcpUrl === undefined ? undefined : `places:${mcpUrl}`, mcpUrl === undefined ? undefined : () => api.placesState(mcpUrl));
  const state = read.value;
  const [setTab, setSetTab] = useState<SetTab>('days');
  const following = useFollowed(mcpUrl ?? '');
  const old = isOld(read.at);
  const updated = read.at === null ? null : new Date(read.at).toLocaleTimeString(t.dateLocale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const small = (rows: PlaceRow[], none: string) => (rows.length === 0 ? <p className="cloud-fold-empty">{none}</p> : <ul className="place-rows place-scroll">{rows.map((row) => <PlaceLine key={row.place} row={row} mcpUrl={mcpUrl!} />)}</ul>);
  const folds: CloudFold[] = state === null ? [] : [
    ...(state.changed.length > 0 ? [{ id: 'changed', label: s.changed, count: state.changed.length, tone: 'danger' as const, content: small(state.changed, '') }] : []),
    { id: 'refused', label: s.refusals, count: state.refused.last.filter((one) => one.act === 'deny').length || undefined, content: state.refused.last.length === 0 ? <p className="cloud-fold-empty">{s.noRefusals}</p> : (
      <ul className="cloud-rows b2-scroll">
        {state.refused.last.map((one) => (
          <li className="cloud-row b2-row-plan" key={`${one.at}${one.rule}${one.path ?? ''}`} title={one.cwd ?? undefined}>
            <Pill tone={one.act === 'deny' ? 'danger' : 'muted'}>{one.sure ? s.acts[one.act] ?? one.act : s.unsure}</Pill>
            <span className="mono" title={one.path ?? undefined}>{one.path ?? '—'}</span>
            <span className="cloud-row-facts">{[s.ruleNames[one.rule] ?? one.rule, one.client].filter(Boolean).join(' · ')}</span>
            <span className="cloud-row-time">{formatTime(one.at, t.dateLocale)}</span>
          </li>
        ))}
      </ul>
    ) },
    { id: 'rules', label: s.rules, content: <Rules state={state} mcpUrl={mcpUrl!} onState={read.put} /> },
    { id: 'settings', label: s.settings, content: <PlaceSettings state={state} mcpUrl={mcpUrl!} onState={read.put} tab={setTab} onTab={setSetTab} /> },
  ];
  return (
    <main className="page sheet page-desk">
      <div className="page-inner cloud-page place-pagebody">
        <header className="page-head">
          <div>
            <h1>{s.title}</h1>
            <p>{s.subtitle}</p>
          </div>
          <div className="cloud-head-tools">
            {state !== null && <label className="cloud-switch place-switch">{s.master}<Switch checked={!state.rules.record_only} label={s.master} onChange={async (on) => { const next = await run(() => api.placesPolicy(mcpUrl!, { record_only: !on }), on ? s.masterOn : s.masterOff); if (next !== undefined) read.put(next); }} /></label>}
            {updated !== null && <span className={read.failed || old ? 'cloud-stale' : undefined} title={read.failed ? t.cloud.refreshFailed : undefined}>{old ? t.cloud.updatedOld(updated) : t.cloud.updated(updated)}</span>}
            <button type="button" className="btn btn-sm cloud-refresh" disabled={read.loading} onClick={() => void read.refresh().catch(() => notify('danger', t.cloud.refreshFailed))}>
              <span className={`cloud-refresh-icon ${read.loading ? 'is-spinning' : ''}`}><Icon name="restart" size={14} /></span>
              {t.cloud.refresh}
            </button>
          </div>
        </header>
        {state === null ? <p className="cloud-empty">{read.failed ? s.readFailed : t.console.loading}</p> : (
          <>
            {state.rules.record_only && <p className="place-off" role="status">{s.offNote}</p>}
            {/* The drives are not folders: their free room stands in the head line, red with its line only when below it. */}
            <CloudProvider name={s.overview} pill={<Pill tone="muted">{state.rounds_at === null ? s.noRound : s.roundAt(formatTime(state.rounds_at, t.dateLocale))}</Pill>}
              tools={state.space.length === 0 ? undefined : <ul className="place-space">{state.space.map((one) => <li key={one.drive} className={one.free_gb < one.line_gb ? 'is-low' : ''} title={s.line(one.line_gb)}>{s.free(one.drive)}<b>{Math.round(one.free_gb)} GB</b>{one.free_gb < one.line_gb && <small>{s.line(one.line_gb)}</small>}</li>)}</ul>}>
              <div className="cloud-tiles">
                <CloudTile label={s.asking} value={state.asking.length} of={s.items} warn={state.asking.length > 0} sub={state.asking.length > 0 ? gbText(sum(state.asking)) : s.nothingAsked} />
                <CloudTile label={s.todo} value={state.todo.items} of={s.items} sub={state.todo.items > 0 ? s.todoSub(gbText(state.todo.gb)) : s.nothingTodo} />
                <CloudTile label={s.writtenToday} value={(state.days.at(-1)?.writes ?? 0).toLocaleString(t.dateLocale)} of={s.times} sub={s.madeToday(state.days.at(-1)?.made ?? 0)}>
                  {state.days.length > 2 && <CloudSpark points={state.days.map((day): [number, number] => [Date.parse(`${day.day}T12:00:00`) / 1000, day.writes])} label={s.writesTrend} />}
                </CloudTile>
                <CloudTile label={s.before} value={state.before.places} of={s.items} sub={s.beforeSub(gbText(state.before.gb))} />
              </div>
              <CloudFolds folds={folds} />
            </CloudProvider>
            <FollowContext.Provider value={following}>
              <Requests state={state} mcpUrl={mcpUrl!} onState={() => read.refresh()} />
              <Opened state={state} mcpUrl={mcpUrl!} onState={() => read.refresh()} />
              <Releases state={state} mcpUrl={mcpUrl!} onState={() => read.refresh()} />
              {(state.asking.length > 0 || (state.clearing != null && !state.clearing.over)) && <Asking state={state} mcpUrl={mcpUrl!} onState={() => read.refresh()} />}
              <Scope state={state} mcpUrl={mcpUrl!} onState={read.put} />
              <Activity mcpUrl={mcpUrl!} />
              <Room state={state} />
              <Todo state={state} mcpUrl={mcpUrl!} onState={() => read.refresh()} />
              <OldOnes mcpUrl={mcpUrl!} onChanged={() => read.refresh()} />
              <Projects state={state} mcpUrl={mcpUrl!} />
            </FollowContext.Provider>
          </>
        )}
      </div>
    </main>
  );
}
