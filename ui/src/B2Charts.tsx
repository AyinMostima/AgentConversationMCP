// What the Backblaze B2 panel draws: how the bucket grew, what went in each day, the way data
// takes between the platforms, the bucket and Drive, and the lists behind the Schedule and
// Statistics chips. One ink for magnitude; green, amber and red are states and nothing else.
import { useState, type ReactNode } from 'react';
import type { B2Job, B2Schedule, B2State, B2Stats, B2Sum } from './api';
import { b2SizeText } from './B2';
import { CloudMeter } from './CloudParts';
import { Pill, formatFullTime, formatTime } from './format';
import { useI18n } from './i18n';

type Point = NonNullable<B2State['history']>[number];

const dayText = (iso: string, locale: string) => new Date(iso).toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
const signed = (bytes: number) => `${bytes < 0 ? '−' : '+'}${b2SizeText(Math.abs(bytes))}`;

/** A chart's frame: what it shows, the figure that matters, then the plot. */
function Chart({ label, value, note, children }: { label: string; value: ReactNode; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="b2-chart">
      <header>
        <span>{label}</span>
        <strong>{value}</strong>
        {note !== undefined && <em>{note}</em>}
      </header>
      {children}
    </section>
  );
}

/** How the bucket grew: its size at each count, as a line over time. Hover reads one count. */
export function B2Trend({ history, stats }: { history: Point[]; stats: B2Stats | null }) {
  const { t } = useI18n();
  const [at, setAt] = useState<number | null>(null);
  const points = history.filter((one) => Number.isFinite(Date.parse(one.at)));
  const growth = stats?.growth_bytes_per_day;
  const value = growth === undefined ? t.b2.trendNone : t.b2.perDay(signed(growth));
  const ahead = stats?.in_30_days;
  const note = ahead === undefined ? undefined : t.b2.in30(b2SizeText(ahead.bytes), `$${ahead.storage_usd_month.toFixed(2)}`);
  if (points.length < 2) {
    return (
      <Chart label={t.b2.trend} value={value} note={note}>
        <p className="b2-plot b2-plot-empty">{t.b2.trendWait}</p>
      </Chart>
    );
  }
  const first = Date.parse(points[0].at);
  const span = Math.max(1, Date.parse(points[points.length - 1].at) - first);
  const values = points.map((one) => one.bytes);
  const low = Math.min(...values);
  const high = Math.max(...values);
  // A flat line sits in the middle; otherwise the range of the counts fills the plot, and both ends are labelled.
  const y = (bytes: number) => (high === low ? 50 : 80 - ((bytes - low) / (high - low)) * 62);
  const x = (iso: string) => ((Date.parse(iso) - first) / span) * 100;
  const line = points.map((one, index) => `${index === 0 ? 'M' : 'L'}${x(one.at).toFixed(2)} ${y(one.bytes).toFixed(2)}`).join(' ');
  const seen = at === null ? null : points[at];
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const where = ((event.clientX - box.left) / Math.max(1, box.width)) * 100;
    let near = 0;
    for (let index = 1; index < points.length; index += 1) if (Math.abs(x(points[index].at) - where) < Math.abs(x(points[near].at) - where)) near = index;
    setAt(near);
  };
  const last = points[points.length - 1];
  return (
    <Chart label={t.b2.trend} value={value} note={note}>
      <div className="b2-plot" onPointerMove={move} onPointerLeave={() => setAt(null)} role="img" aria-label={t.b2.trendAria(points.length, b2SizeText(points[0].bytes), b2SizeText(last.bytes))}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {high !== low && <><line className="b2-plot-grid" x1="0" x2="100" y1="18" y2="18" /><line className="b2-plot-grid" x1="0" x2="100" y1="80" y2="80" /></>}
          <path className="b2-plot-area" d={`${line} L100 100 L0 100 Z`} />
          <path className="b2-plot-line" d={line} />
        </svg>
        <span className="b2-plot-mark" style={{ bottom: `${100 - y(high)}%` }}>{b2SizeText(high)}</span>
        {high !== low && <span className="b2-plot-mark" style={{ top: '80%' }}>{b2SizeText(low)}</span>}
        <i className="b2-plot-dot" style={{ left: `${x((seen ?? last).at)}%`, top: `${y((seen ?? last).bytes)}%` }} />
        {seen !== null && (
          <>
            <i className="b2-plot-cross" style={{ left: `${x(seen.at)}%` }} />
            <div className={`b2-tip ${x(seen.at) > 60 ? 'is-left' : ''}`} style={{ left: `${x(seen.at)}%` }}>
              <b>{b2SizeText(seen.bytes)}</b>
              <span>{t.b2.files(seen.count.toLocaleString(t.dateLocale))}</span>
              <span>{formatFullTime(seen.at, t.dateLocale)}</span>
            </div>
          </>
        )}
      </div>
      <footer className="b2-axis"><span>{dayText(points[0].at, t.dateLocale)}</span><span>{t.b2.countsOf(points.length)}</span><span>{dayText(last.at, t.dateLocale)}</span></footer>
    </Chart>
  );
}

/** What AGORA put into the bucket on each of the last fourteen days. Hover reads one day. */
export function B2Daily({ stats }: { stats: B2Stats }) {
  const { t } = useI18n();
  const [at, setAt] = useState<number | null>(null);
  const days = stats.daily;
  const top = Math.max(1, ...days.map((one) => one.bytes));
  const seen = at === null ? null : days[at];
  const any = days.some((one) => one.uploads > 0);
  const speed = stats.bytes_per_second === undefined ? undefined : t.b2.speed(`${b2SizeText(stats.bytes_per_second)}/s`);
  return (
    <Chart label={t.b2.daily} value={t.b2.weekSum(b2SizeText(stats.week.bytes), stats.week.uploads)} note={[t.b2.daySum(b2SizeText(stats.day.bytes), stats.day.uploads), speed].filter(Boolean).join(' · ')}>
      <div className="b2-plot b2-bars" onPointerLeave={() => setAt(null)} role="img" aria-label={t.b2.dailyAria(b2SizeText(stats.week.bytes), stats.week.uploads)}>
        {days.map((one, index) => (
          <div key={one.day} className={`b2-day ${at === index ? 'is-on' : ''}`} onPointerEnter={() => setAt(index)}>
            {/* A day with uploads and no bytes (all failed, or tiny) still shows that something happened. */}
            {one.failed > 0 && <b aria-hidden="true" />}
            <i style={{ height: one.uploads === 0 ? '0' : `${Math.max(3, (one.bytes / top) * 84)}%` }} />
          </div>
        ))}
        {any && <span className="b2-plot-mark b2-plot-top">{b2SizeText(top)}</span>}
        {seen !== null && at !== null && (
          <div className={`b2-tip ${at > days.length * 0.6 ? 'is-left' : ''}`} style={{ left: `${((at + 0.5) / days.length) * 100}%` }}>
            <b>{b2SizeText(seen.bytes)}</b>
            <span>{t.b2.uploadsOn(seen.uploads, seen.files.toLocaleString(t.dateLocale))}</span>
            {seen.failed > 0 && <span className="b2-tip-bad">{t.b2.failedOn(seen.failed)}</span>}
            <span>{dayText(`${seen.day}T12:00:00`, t.dateLocale)}</span>
          </div>
        )}
      </div>
      <footer className="b2-axis"><span>{dayText(`${days[0].day}T12:00:00`, t.dateLocale)}</span><span>{t.b2.last14}</span><span>{t.b2.today}</span></footer>
    </Chart>
  );
}

type Row = { key: string; kind: string; tone: string; what: string; facts: string; when: ReactNode; title?: string };

/** What is under way and what comes next, as one list: the newest state of every copy AGORA looks after. */
export function B2ScheduleList({ plan }: { plan: B2Schedule }) {
  const { t } = useI18n();
  const time = (iso: string | undefined) => (iso === undefined ? '' : formatTime(iso, t.dateLocale));
  const since = (iso: string | undefined) => (iso === undefined ? '' : t.b2.sinceTime(time(iso)));
  const job = (one: B2Job) => [one.target, one.by, one.name !== one.run_id ? one.name : undefined].filter(Boolean).join(' · ');
  const rows: Row[] = [
    ...(plan.retrying ?? []).map((one) => ({ key: `r-${one.run_id}`, kind: t.b2.kindRetry, tone: 'warn', what: one.path ?? one.run_id, facts: job(one), title: one.why, when: one.next_try_at ? t.b2.nextTry(time(one.next_try_at), one.tries ?? 0) : t.b2.noMoreTries(one.tries ?? 0) })),
    ...(plan.ending ?? []).map((one) => ({ key: `e-${one.run_id}`, kind: t.b2.kindEnding, tone: 'ok', what: one.path ?? one.run_id, facts: job(one), when: since(one.since) })),
    ...(plan.syncing ?? []).map((one) => ({ key: `s-${one.run_id}`, kind: one.important ? t.b2.kindSyncImportant : t.b2.kindSync, tone: 'ok', what: one.path ?? one.run_id, facts: job(one), when: since(one.since) })),
    ...(plan.to_drive ?? []).map((one) => ({ key: `d-${one.id}`, kind: one.state === 'waiting' ? t.b2.kindDriveWaits : t.b2.kindToDrive, tone: one.state === 'waiting' ? 'warn' : 'ok', what: one.path, facts: [one.from === 'b2' ? t.b2.fromBucket : one.from, one.by, one.id].filter(Boolean).join(' · '), when: one.state === 'waiting' && one.retry_at ? t.b2.retryAt(time(one.retry_at)) : since(one.started_at) })),
    ...(plan.both_pending ?? []).map((one) => ({ key: `b-${one.run_id}`, kind: one.has === 'b2' ? t.b2.kindOnlyB2 : t.b2.kindOnlyDrive, tone: 'warn', what: one.path ?? one.run_id, facts: job(one), title: one.waits, when: since(one.since) })),
    ...(plan.kept?.items ?? []).map((one) => ({ key: `k-${one.id}`, kind: t.b2.kindKept, tone: 'muted', what: one.at ?? one.id, facts: [one.bytes !== undefined ? b2SizeText(one.bytes) : undefined, one.files !== undefined ? t.b2.files(one.files.toLocaleString(t.dateLocale)) : undefined, one.for_drive].filter(Boolean).join(' · '), when: since(one.since) })),
  ];
  return (
    <>
      <div className="thunder-detail-grid b2-plan-facts">
        <span>{t.b2.nextCount}<b>{plan.counting ? t.b2.countingNow : plan.next_count_at ? formatTime(plan.next_count_at, t.dateLocale) : t.b2.neverCounted}</b></span>
        <span>{t.b2.driveLimit}<b>{plan.drive_cap?.state === 'capped' ? t.b2.driveCapped : plan.drive_cap?.state === 'ok' ? t.b2.driveOk : t.b2.driveUnknown}</b></span>
        <span>{t.b2.keysOut}<b>{plan.keys.lent > 0 && plan.keys.next_expiry ? t.b2.keysUntil(plan.keys.lent, formatTime(plan.keys.next_expiry, t.dateLocale)) : t.b2.noKeys}</b></span>
        <span>{t.b2.heldForDrive}<b>{(plan.waiting_for_drive?.count ?? 0) > 0 ? t.b2.heldItems(plan.waiting_for_drive!.count, b2SizeText(plan.waiting_for_drive!.bytes)) : t.b2.none}</b></span>
      </div>
      {rows.length === 0 ? <p className="cloud-fold-empty">{t.b2.planEmpty}</p> : (
        <ul className="cloud-rows b2-scroll">
          {rows.map((row) => (
            <li className="cloud-row b2-row-plan" key={row.key} title={row.title}>
              <Pill tone={row.tone}>{row.kind}</Pill>
              <span className="mono" title={row.what}>{row.what}</span>
              <span className="cloud-row-facts" title={row.facts}>{row.facts}</span>
              <span className="cloud-row-time">{row.when}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="cloud-fold-note b2-foot-note">{t.b2.planNote}</p>
    </>
  );
}

/** One group of uploads as rows of bars: who or where from, how much, how often. */
function Shares({ title, rows }: { title: string; rows: (B2Sum & { name: string })[] }) {
  const { t } = useI18n();
  const top = Math.max(1, ...rows.map((one) => one.bytes));
  return (
    <div className="b2-shares">
      <span>{title}</span>
      {rows.length === 0 ? <p className="cloud-fold-empty">{t.b2.none}</p> : (
        <ul className="cloud-rows">
          {rows.map((one) => (
            <li className="cloud-row b2-row-share" key={one.name}>
              <strong className="b2-name"><span>{t.b2.platform[one.name] ?? one.name}</span></strong>
              <CloudMeter value={one.bytes} max={top} tone="ink" />
              <span className="b2-num b2-size">{b2SizeText(one.bytes)}</span>
              <span className="b2-num">{t.b2.uploadsCount(one.uploads)}</span>
              <span className={`b2-num ${one.failed > 0 ? 'b2-bad' : ''}`}>{one.failed > 0 ? t.b2.failedOn(one.failed) : t.b2.allVerified}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The figures behind the charts: the last day and week, and the last thirty days by platform and by who. */
export function B2StatsView({ stats }: { stats: B2Stats }) {
  const { t } = useI18n();
  const sum = (one: B2Sum) => t.b2.sumLine(b2SizeText(one.bytes), one.uploads, one.files.toLocaleString(t.dateLocale));
  const rate = (one: B2Sum) => (one.uploads === 0 ? '—' : `${Math.round(((one.uploads - one.failed) / one.uploads) * 100)}%`);
  return (
    <div className="b2-detail">
      <div className="thunder-detail-grid">
        <span>{t.b2.last24}<b>{sum(stats.day)}</b></span>
        <span>{t.b2.last7}<b>{sum(stats.week)}</b></span>
        <span>{t.b2.verifiedRate}<b className={stats.week.failed > 0 ? 'b2-bad' : undefined}>{rate(stats.week)}</b></span>
        <span>{t.b2.avgSpeed}<b>{stats.bytes_per_second !== undefined ? `${b2SizeText(stats.bytes_per_second)}/s` : '—'}</b></span>
        <span>{t.b2.growth}<b>{stats.growth_bytes_per_day !== undefined ? t.b2.perDay(signed(stats.growth_bytes_per_day)) : '—'}</b></span>
        <span>{t.b2.ahead}<b>{stats.in_30_days !== undefined ? t.b2.in30(b2SizeText(stats.in_30_days.bytes), `$${stats.in_30_days.storage_usd_month.toFixed(2)}`) : '—'}</b></span>
      </div>
      <Shares title={t.b2.byPlatform} rows={stats.by_platform} />
      <Shares title={t.b2.bySession} rows={stats.by_session} />
    </div>
  );
}

/** The mark of a chip that has something to say. */
export const planCount = (plan: B2Schedule | null | undefined) => (plan === null || plan === undefined ? 0 : (plan.syncing?.length ?? 0) + (plan.ending?.length ?? 0) + (plan.retrying?.length ?? 0) + (plan.to_drive?.length ?? 0) + (plan.both_pending?.length ?? 0));
export const planWarns = (plan: B2Schedule | null | undefined) => (plan?.retrying?.length ?? 0) > 0 || (plan?.both_pending?.length ?? 0) > 0 || (plan?.to_drive ?? []).some((one) => one.state === 'waiting') || plan?.drive_cap?.state === 'capped';
