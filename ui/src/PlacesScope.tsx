// What is looked at: the drives with their free room, and the folders the operator took in, each
// as one that may be written to or only read. Only these are counted; nothing else on the computer
// is gone through. A folder is added by walking to it from a drive.
import { useContext, useEffect, useState } from 'react';
import type { Browse, PlacesState, Survey, SurveyArea } from './api';
import { Dialog, useConsole } from './App';
import { CloudSpark } from './CloudParts';
import { ActionButton, Icon, MoreButton, Segmented, Switch, formatFullTime, formatTime } from './format';
import { useI18n } from './i18n';
import { FollowContext } from './PlacesFollow';
import { Fold, FoldCard, ScrollArea, bytesText, leaf, tail } from './PlacesKit';

type Mode = 'write' | 'read';
const same = (left: string, right: string) => left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase();
const DAY = 86_400_000;

/** The way from the computer down to a folder, a step for each name. */
function steps(path: string): { name: string; path: string }[] {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.map((name, index) => ({ name, path: index === 0 ? `${name}\\` : parts.slice(0, index + 1).join('\\') }));
}

/** Walking to a folder: the drives, then what each folder holds. Nothing is counted on the way. */
function Browser({ mcpUrl, start, survey, taken, busy, onClose, onAdd, onCount }: { mcpUrl: string; start: string; survey: Survey | null; /** What the operator took in by name. */ taken: { path: string; mode: Mode }[]; busy: boolean; onClose: () => void; onAdd: (path: string, mode: Mode) => Promise<boolean>; onCount: (path: string) => Promise<unknown> }) {
  const { api } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const { followed, follow } = useContext(FollowContext);
  const [path, setPath] = useState(start);
  const [found, setFound] = useState<Browse | null | 'failed'>(null);
  const [mode, setMode] = useState<Mode>('write');
  const [seen, setSeen] = useState(0);
  useEffect(() => {
    if (path === '') { setFound(null); return undefined; }
    let live = true;
    api.placesBrowse(mcpUrl, path).then((next) => live && setFound(next), () => live && setFound('failed'));
    return () => { live = false; };
  }, [api, mcpUrl, path, seen]);
  const go = (next: string) => { if (next !== path) { setFound(null); setPath(next); } };
  const here = found !== null && found !== 'failed' && same(found.path, path) ? found : null;
  const isFollowed = followed?.folders.some((one) => same(one.path, path)) ?? false;
  const way = steps(path);
  // Said of a folder in the list only what is its own: taken in by name, a project, an owner, protection.
  const facts = (one: Browse['folders'][number]) => { const named = taken.find((each) => same(each.path, one.path)); return [named === undefined ? null : s.taken(named.mode === 'read' ? s.readOnly : s.readWrite), one.project, one.owner, one.protected !== null ? s.guarded : null].filter(Boolean).join(' · '); };
  // A folder inside one that is taken in follows it, and can still be taken in by itself: as read only, say.
  const own = taken.find((one) => same(one.path, path));
  return (
    <Dialog title={s.browse} onClose={onClose} wide>
      <div className="form browse">
        <nav className="browse-way" aria-label={s.browseWay}>
          <button type="button" className={path === '' ? 'is-here' : ''} onClick={() => go('')}>{s.thisComputer}</button>
          {way.map((one, index) => <span key={one.path}><Icon name="down" size={12} /><button type="button" className={index === way.length - 1 ? 'is-here' : ''} onClick={() => go(one.path)}>{one.name}</button></span>)}
        </nav>
        <div className="browse-list" key={path}>
          {path === '' ? (
            survey === null ? <p className="cloud-fold-empty">{t.folders.loading}</p> : (
              <ul>
                {survey.drives.map((one) => (
                  <li key={one.drive}><button type="button" className="browse-row" onClick={() => go(`${one.drive}\\`)}>
                    <span className="old-icon"><Icon name="archive" size={15} /></span>
                    <span className="place-name"><b>{[one.drive, one.label].filter(Boolean).join(' · ')}</b><small>{t.places.freeOf(bytesText(one.free), bytesText(one.total))}</small></span>
                    {one.areas > 0 && <small className="browse-in">{s.inScope(one.areas)}</small>}
                    <Icon name="down" size={14} />
                  </button></li>
                ))}
              </ul>
            )
          ) : found === 'failed' ? <p className="cloud-fold-empty">{s.browseFailed}</p> : here === null ? <p className="cloud-fold-empty">{t.folders.loading}</p> : here.folders.length === 0 ? <p className="cloud-fold-empty">{s.noFolders(here.loose)}</p> : (
            <ul>
              {here.folders.map((one) => (
                <li key={one.path}><button type="button" className="browse-row" disabled={one.shut === true} title={one.shut === true ? s.shut : one.path} onClick={() => go(one.path)}>
                  <span className="old-icon"><Icon name={one.shut === true ? 'lock' : 'folder'} size={15} /></span>
                  <span className="place-name"><b>{one.name}</b>{facts(one) !== '' && <small>{facts(one)}</small>}</span>
                  {one.bytes !== null && <small className="browse-in">{bytesText(one.bytes)}</small>}
                  {one.shut !== true && <Icon name="down" size={14} />}
                </button></li>
              ))}
              {(here.loose > 0 || Boolean(here.more)) && <li className="browse-note">{[here.loose > 0 ? s.looseHere(here.loose) : null, here.more ? s.moreHere : null].filter(Boolean).join(' · ')}</li>}
            </ul>
          )}
        </div>
        {path === '' || way.length < 2 ? <div className="browse-foot"><p className="browse-hint">{s.browseHint}</p></div> : (
          <div className="browse-foot">
            <div className="browse-here">
              <span><b className="mono" title={path}>{leaf(path)}</b><small>{here === null ? ' ' : here.bytes === null ? s.notCounted : [bytesText(here.bytes), here.files === null ? null : t.b2.files(here.files.toLocaleString(t.dateLocale)), here.at ? s.countedAt(formatTime(here.at, t.dateLocale)) : null].filter(Boolean).join(' · ')}</small></span>
              <ActionButton className="btn btn-sm" disabled={busy} title={busy ? s.countBusy : s.countHint} onAction={async () => { await onCount(path); setSeen((value) => value + 1); }}>{s.count}</ActionButton>
              <label className="cloud-switch place-switch">{s.follow}<Switch checked={isFollowed} label={s.follow} onChange={(next) => follow(path, next)} /></label>
            </div>
            <div className="browse-take">
              {own !== undefined ? <span className="browse-taken"><Icon name="check" size={14} />{s.taken(own.mode === 'read' ? s.readOnly : s.readWrite)}</span> : (
                <>
                  <Segmented size="sm" label={s.mode} value={mode} onChange={setMode} options={[{ id: 'write', label: s.readWrite }, { id: 'read', label: s.readOnly }]} />
                  <ActionButton className="btn btn-primary btn-sm" onAction={async () => { if (await onAdd(path, mode)) onClose(); }}>{s.take}</ActionButton>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** One folder that is looked at: how it may be used, how big it is and whether it grows; its largest parts when opened. */
function AreaLine({ area, inside, busy, counting, onMode, onCount, onStop, onBrowse, onDrop }: {
  area: SurveyArea; inside: SurveyArea[]; busy: boolean; counting: boolean; onMode: (mode: Mode) => void; onCount: () => Promise<unknown>; onStop: () => Promise<unknown>; onBrowse: (path: string) => void; onDrop: () => Promise<unknown>;
}) {
  const { t } = useI18n();
  const s = t.folders;
  const [open, setOpen] = useState(false);
  const days = area.grown === null ? 0 : Math.max(1, Math.round((Date.now() - Date.parse(area.grown.since)) / DAY));
  const facts = [
    area.is === 'project' ? s.isProject : area.is === 'work' ? s.isWork : null,
    counting ? s.counting : area.failed !== null ? s.countFailed : area.at === null ? s.notCounted : s.countedAt(formatTime(area.at, t.dateLocale)),
    area.grown !== null && area.grown.bytes !== 0 ? (area.grown.bytes > 0 ? s.grew : s.shrank)(bytesText(Math.abs(area.grown.bytes)), days) : null,
    area.unread > 0 ? s.unread(area.unread) : null,
  ].filter(Boolean).join(' · ');
  const top = Math.max(1, ...area.top.map((one) => one.bytes));
  const fixed = area.is !== 'area';
  return (
    <li className={`place-row ${open ? 'is-open' : ''}`}>
      <div className="place-line scope-line">
        <span className="old-icon"><Icon name={area.mode === 'read' ? 'lock' : 'folder'} size={15} /></span>
        <span className="place-name"><b className="mono" title={area.path}>{tail(area.path)}</b><small title={area.at === null ? undefined : formatFullTime(area.at, t.dateLocale)}>{facts}</small></span>
        <span className="scope-mode">{fixed ? <span className="scope-fixed" title={s.fixedHint}>{area.mode === 'read' ? s.readOnly : s.readWrite}</span> : <Segmented size="sm" label={s.modeOf(area.path)} value={area.mode} onChange={onMode} options={[{ id: 'write', label: s.readWrite }, { id: 'read', label: s.readOnly }]} />}</span>
        <span className="place-size">{bytesText(area.bytes)}<small>{area.files === null ? t.places.notMeasured : t.b2.files(area.files.toLocaleString(t.dateLocale))}</small></span>
        {counting ? <ActionButton className="btn btn-sm scope-count" onAction={onStop}>{s.stop}</ActionButton> : <ActionButton className="btn btn-sm scope-count" disabled={busy} title={busy ? s.countBusy : s.countHint} onAction={onCount}>{s.count}</ActionButton>}
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={s.partsOf(area.path)} />
      </div>
      <Fold open={open}>
        <div className="scope-more">
          {area.top.length === 0 ? <p className="cloud-fold-empty">{area.at === null ? s.countFirst : s.noParts}</p> : (
            <ul className="place-parts">
              {area.top.slice(0, 8).map((one) => {
                const path = `${area.path.replace(/[\\/]+$/, '')}\\${one.name}`;
                const project = inside.find((each) => same(each.path, path));
                return (
                  <li key={one.name}>
                    <span className="mono" title={path}><button type="button" className="link" onClick={() => onBrowse(path)}>{one.name}</button>{project !== undefined && <em>{s.isProject}</em>}</span>
                    <span className="room-bar" aria-hidden="true"><i style={{ width: `${(one.bytes / top) * 100}%` }} /></span>
                    <b>{bytesText(one.bytes)}</b><small>{t.b2.files(one.files.toLocaleString(t.dateLocale))}</small>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="scope-acts">
            <button type="button" className="link" onClick={() => onBrowse(area.path)}>{s.lookInside}</button>
            {fixed ? <span>{s.fixedHint}</span> : <ActionButton className="link scope-drop" onAction={onDrop}>{s.drop}</ActionButton>}
          </p>
        </div>
      </Fold>
    </li>
  );
}

export function Scope({ state, mcpUrl, onState }: { state: PlacesState; mcpUrl: string; onState: (next: PlacesState) => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const [survey, setSurvey] = useState<Survey | null | 'failed'>(null);
  const [browsing, setBrowsing] = useState<string | null>(null);
  const data = survey === null || survey === 'failed' ? null : survey;
  const busy = data?.busy ?? null;
  const areas = JSON.stringify(state.policy.areas ?? []);
  useEffect(() => {
    let live = true;
    const load = () => api.placesSurvey(mcpUrl).then((next) => { if (live) setSurvey(next); }, () => { if (live) setSurvey((old) => old ?? 'failed'); });
    void load();
    // Read again only while a folder is being counted.
    const timer = busy === null ? undefined : window.setInterval(() => { if (!document.hidden) void load(); }, 2000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl, areas, busy === null]);
  const put = async (list: { path: string; mode: Mode }[], said: string) => {
    const next = await run(() => api.placesPolicy(mcpUrl, { areas: list }), said);
    if (next !== undefined) onState(next);
    return next !== undefined;
  };
  const taken = state.policy.areas ?? [];
  const count = async (path: string) => { const next = await run(() => api.placesSurveyCount(mcpUrl, path)); if (next !== undefined) setSurvey(next); };
  const stop = async () => { const next = await run(() => api.placesSurveyStop(mcpUrl)); if (next !== undefined) setSurvey(next); };
  // A project or a work folder inside another one is counted with it; what the operator took in is always listed.
  const rows = data?.areas.filter((one) => one.inside === null || one.is === 'area') ?? [];
  return (
    <FoldCard id="scope" name={s.scope} pill={data === null ? undefined : <span className="scope-said">{s.scopeSaid}</span>}
      tools={<button type="button" className="btn btn-sm" onClick={() => setBrowsing('')}><Icon name="plus" size={14} />{s.add}</button>}>
      {survey === null ? <p className="cloud-empty">{t.folders.loading}</p> : data === null ? <p className="cloud-empty">{t.places.readFailed}</p> : (
        <>
          <ul className="room-drives scope-drives">{data.drives.map((one) => {
            const points = state.days.filter((day) => day.free[one.drive] !== undefined).map((day): [number, number] => [Date.parse(`${day.day}T12:00:00`) / 1000, day.free[one.drive]]);
            const low = one.line_gb !== null && one.free / 1024 ** 3 < one.line_gb;
            const said = t.places.freeOf(bytesText(one.free), bytesText(one.total));
            return (
              <li key={one.drive} className={low ? 'is-low' : ''}>
                <button type="button" className="room-drive-name" title={s.browseDrive(one.drive)} onClick={() => setBrowsing(`${one.drive}\\`)}>{[one.drive, one.label].filter(Boolean).join(' ')}<b>{said}</b></button>
                <span className="room-bar" role="img" aria-label={said}><i style={{ width: `${one.total > 0 ? ((one.total - one.free) / one.total) * 100 : 0}%` }} />{one.line_gb !== null && one.total > 0 && <em style={{ left: `${100 - ((one.line_gb * 1024 ** 3) / one.total) * 100}%` }} title={t.places.line(one.line_gb)} />}</span>
                <CloudSpark points={points} label={t.places.freeTrend(one.drive)} width={96} />
              </li>
            );
          })}</ul>
          {rows.length === 0 ? <p className="cloud-empty">{s.noAreas}</p> : (
            <ScrollArea label={s.scope}><ul className="place-rows scope-rows">
              {rows.map((area) => (
                <AreaLine key={area.path} area={area} inside={data.areas.filter((one) => one.inside !== null && same(one.inside, area.path))} busy={busy !== null} counting={busy !== null && same(busy.path, area.path)}
                  onMode={(mode) => void put(taken.map((one) => (same(one.path, area.path) ? { ...one, mode } : one)), t.places.saved)} onCount={() => count(area.path)} onStop={stop} onBrowse={setBrowsing}
                  onDrop={() => put(taken.filter((one) => !same(one.path, area.path)), s.dropped)} />
              ))}
            </ul></ScrollArea>
          )}
        </>
      )}
      {browsing !== null && <Browser mcpUrl={mcpUrl} start={browsing} survey={data} taken={taken} busy={busy !== null} onClose={() => setBrowsing(null)} onCount={count} onAdd={(path, mode) => put([...taken.filter((one) => !same(one.path, path)), { path, mode }], s.added(leaf(path)))} />}
    </FoldCard>
  );
}
