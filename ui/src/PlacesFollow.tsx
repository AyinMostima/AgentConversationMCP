// A closer look at one folder somebody wrote in: what it holds and how it grows, what was written
// last, which programs work in it and who else wrote there. A folder can be followed: its size is
// then noted as time goes, and it stands in a small strip of its own.
import { createContext, useContext, useEffect, useState } from 'react';
import type { FolderLook as Look, Followed } from './api';
import { useConsole } from './App';
import { CloudSpark } from './CloudParts';
import { Icon, Switch, clientDisplayName, formatFullTime, formatTime } from './format';
import { useI18n } from './i18n';
import { Fold, bytesText, tail, useFolded } from './PlacesKit';

/** Which folders are followed, and the way to change it, for every row of the card. */
export const FollowContext = createContext<{ followed: Followed | null; follow: (path: string, on: boolean) => Promise<void> }>({ followed: null, follow: async () => undefined });

const same = (left: string, right: string) => left.replace(/[\\/]+$/, '').toLowerCase() === right.replace(/[\\/]+$/, '').toLowerCase();
const grown = (points: [number, number, number][]) => (points.length < 2 ? null : points[points.length - 1][1] - points[0][1]);

/** What the protection of a folder says, whichever way the service wrote it. */
const guard = (value: Look['protected']) => (value === null ? null : typeof value === 'string' ? value : value.level);

export function FolderLook({ mcpUrl, path, hours }: { mcpUrl: string; path: string; hours: number }) {
  const { api } = useConsole();
  const { t } = useI18n();
  const s = t.folders;
  const { followed, follow } = useContext(FollowContext);
  const [look, setLook] = useState<Look | null | 'failed'>(null);
  const on = followed?.folders.some((one) => same(one.path, path)) ?? (look !== null && look !== 'failed' && look.follow !== null);
  useEffect(() => {
    let live = true;
    api.placesFolder(mcpUrl, path, hours).then((found) => live && setLook(found), () => live && setLook('failed'));
    return () => { live = false; };
  }, [api, mcpUrl, path, hours, on]);
  if (look === null) return <p className="cloud-fold-empty look-wait">{t.folders.loading}</p>;
  if (look === 'failed') return <p className="cloud-fold-empty look-wait">{t.places.readFailed}</p>;
  const points = look.follow?.points ?? [];
  const more = grown(points);
  const level = guard(look.protected);
  const whose = [look.owner, look.project, look.purpose ?? (look.kind === null ? null : t.places.kinds[look.kind] ?? look.kind)].filter(Boolean).join(' · ');
  return (
    <div className="look">
      <div className="look-facts">
        <span>{s.lookSize}<b>{look.bytes === null ? s.notCounted : `${look.more ? '≥ ' : ''}${bytesText(look.bytes)}`}</b>{look.files !== null && <small>{t.b2.files(look.files.toLocaleString(t.dateLocale))}{look.counted_at ? ` · ${s.countedAt(formatTime(look.counted_at, t.dateLocale))}` : ''}</small>}</span>
        <span>{s.lookWhose}<b>{whose === '' ? s.lookNobody : whose}</b>{level !== null && <small><Icon name="lock" size={12} /> {t.places.levels[level] ?? level}</small>}</span>
        <label className="look-follow">
          <span>{s.follow}<small>{on ? (more === null ? s.followJust : s.followGrew(`${more >= 0 ? '+' : '−'}${bytesText(Math.abs(more))}`, formatTime(look.follow?.since ?? new Date().toISOString(), t.dateLocale))) : s.followHint}</small></span>
          {on && <CloudSpark points={points.map((one): [number, number] => [one[0] / 1000, one[1]])} label={s.followTrend} width={84} height={24} />}
          <Switch checked={on} label={s.follow} onChange={(next) => follow(path, next)} />
        </label>
      </div>
      {!look.there && <p className="look-note">{s.lookGone}</p>}
      {look.recent.length > 0 && (
        <section><h4>{s.lookRecent}</h4><ul className="look-list">{look.recent.slice(0, 5).map((one) => <li key={one.name}><b className="mono" title={one.name}>{one.name}</b><span>{bytesText(one.bytes)}</span><time title={formatFullTime(one.at, t.dateLocale)}>{formatTime(one.at, t.dateLocale)}</time></li>)}</ul></section>
      )}
      {look.programs.length > 0 && (
        <section><h4>{s.lookPrograms}</h4><ul className="look-list">{look.programs.slice(0, 5).map((one) => <li key={one.id}><b title={one.cwd ?? undefined}>{one.does ?? one.name}</b><span>{t.programs.takes(Math.round(one.cpu), one.gpu > 0 ? Math.round(one.gpu) : null, bytesText(one.memory))}</span><time>{t.programs.states[one.state] ?? one.state}</time></li>)}</ul></section>
      )}
      {look.writers.length > 0 && (
        <section><h4>{s.lookWriters}</h4><ul className="look-list">{look.writers.slice(0, 4).map((one) => <li key={one.who}><b>{one.client !== null && one.who === one.client ? clientDisplayName(one.client) : one.who}</b><span>{[one.writes + one.makes + one.removes + one.moves + one.runs > 0 ? t.places.calls(one.writes + one.makes + one.removes + one.moves + one.runs) : null, one.removes > 0 ? t.places.removedIn(one.removes) : null, one.above ? s.lookAbove : null].filter(Boolean).join(' · ')}</span><time title={formatFullTime(one.last, t.dateLocale)}>{formatTime(one.last, t.dateLocale)}</time></li>)}</ul></section>
      )}
    </div>
  );
}

/** The folders that are followed: folded to one line, each with how it grew. */
export function Following() {
  const { t } = useI18n();
  const s = t.folders;
  const { followed, follow } = useContext(FollowContext);
  const [folded, setFolded] = useFolded('following', true);
  const rows = followed?.folders ?? [];
  if (rows.length === 0) return null;
  return (
    <div className={`following ${folded ? '' : 'is-open'}`}>
      <button type="button" className="following-head" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
        <Icon name="pulse" size={14} />
        <b>{s.following(rows.length)}</b>
        <Icon name="down" size={14} />
      </button>
      <Fold open={!folded}>
        <ul className="following-rows">
          {rows.map((one) => {
            const more = grown(one.points);
            return (
              <li key={one.path}>
                <span className="following-name"><b className="mono" title={one.path}>{tail(one.path)}</b><small>{[s.followSince(formatTime(one.since, t.dateLocale)), more === null || more === 0 ? null : `${more > 0 ? '+' : '−'}${bytesText(Math.abs(more))}`].filter(Boolean).join(' · ')}</small></span>
                <CloudSpark points={one.points.map((each): [number, number] => [each[0] / 1000, each[1]])} label={s.followTrend} width={96} height={24} />
                <span className="following-size">{bytesText(one.bytes)}</span>
                <button type="button" className="btn btn-sm btn-quiet" onClick={() => void follow(one.path, false)}>{s.unfollow}</button>
              </li>
            );
          })}
        </ul>
      </Fold>
    </div>
  );
}

/** Reads which folders are followed and keeps it for the rows below. */
export function useFollowed(mcpUrl: string): { followed: Followed | null; follow: (path: string, on: boolean) => Promise<void> } {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [followed, setFollowed] = useState<Followed | null>(null);
  useEffect(() => {
    if (mcpUrl === '') return undefined;
    let live = true;
    const load = () => api.placesFollowed(mcpUrl).then((next) => { if (live) setFollowed(next); }, () => undefined);
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, mcpUrl]);
  const follow = async (path: string, on: boolean) => {
    const next = await run(() => api.placesFollow(mcpUrl, path, on), on ? t.folders.followOn : t.folders.followOff);
    if (next !== undefined) setFollowed(next);
  };
  return { followed, follow };
}
