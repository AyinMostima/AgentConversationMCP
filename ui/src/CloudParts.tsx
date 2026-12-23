// The parts every provider on the Cloud compute page is built from, so that Colab and
// Thunder read the same way: a card with a head line, one row of tiles, one list of
// machines in one row format, and the secondary material behind chips at the foot.
import { createContext, useContext, useState, type ReactNode } from 'react';
import { isOld } from './cached';
import { MoreButton } from './format';
import { useI18n } from './i18n';

export type CloudTone = 'ok' | 'warn' | 'danger' | 'muted';

/** A thin bar: how much of a cap is taken. Turns amber near the cap and red at it unless a tone is given. */
export function CloudMeter({ value, max, tone, label }: { value: number; max: number; tone?: 'ink' | 'accent' | CloudTone; label?: string }) {
  const part = max > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, value / max)) : 0;
  const shown = tone ?? (part >= 1 ? 'danger' : part >= 0.8 ? 'warn' : 'ink');
  return (
    <span className={`meter meter-${shown}`} role={label === undefined ? undefined : 'img'} aria-label={label} title={label} aria-hidden={label === undefined ? true : undefined}>
      <span className="meter-fill" style={{ width: `${part * 100}%` }} />
    </span>
  );
}

/** One figure of a provider: what it is, the number, what it is measured against, and a small visual under it. */
export function CloudTile({ label, value, of, sub, alert = false, warn = false, children }: { label: string; value: ReactNode; of?: ReactNode; sub?: ReactNode; alert?: boolean; /** Not yet an alert: the line under the figure turns amber. */ warn?: boolean; children?: ReactNode }) {
  return (
    <div className={`cloud-tile ${alert ? 'is-alert' : warn ? 'is-warn' : ''}`}>
      <span className="cloud-tile-label">{label}</span>
      <strong className="cloud-tile-value">
        {value}
        {of !== undefined && <span className="cloud-of"> {of}</span>}
      </strong>
      {sub !== undefined && <span className="cloud-tile-sub">{sub}</span>}
      {children !== undefined && children !== null && children !== false && <div className="cloud-tile-visual">{children}</div>}
    </div>
  );
}

/** Which hardware the machines are, as one segmented bar with its key under it. */
export function CloudMix({ kinds }: { kinds: string[] }) {
  const counts = new Map<string, number>();
  for (const kind of kinds) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = [...counts].sort((left, right) => right[1] - left[1]);
  if (parts.length === 0) {
    return null;
  }
  const text = parts.map(([kind, times]) => (times > 1 ? `${kind} \u00d7${times}` : kind)).join(' \u00b7 ');
  return (
    <div className="cloud-mix" role="img" aria-label={text} title={text}>
      <span className="cloud-mix-bar">
        {parts.map(([kind, times]) => <i key={kind} style={{ flexGrow: times }} />)}
      </span>
      <span className="cloud-mix-key">
        {parts.slice(0, 4).map(([kind, times]) => (
          <span key={kind}><i />{kind}{times > 1 ? ` \u00d7${times}` : ''}</span>
        ))}
      </span>
    </div>
  );
}

/** How a balance went, as a small filled line with a dot at now: [unix seconds, value] points, oldest first. Nothing when it has too few points to say anything. */
export function CloudSpark({ points, label, width = 120, height = 26 }: { points: [number, number][]; label: string; width?: number; height?: number }) {
  if (points.length < 3) {
    return null;
  }
  const values = points.map((point) => point[1]);
  const low = Math.min(...values);
  const high = Math.max(...values);
  if (high === low) {
    return null;
  }
  const from = points[0][0];
  const span = Math.max(1, points[points.length - 1][0] - from);
  const at = points.map(([time, value]) => [((time - from) / span) * (width - 6) + 3, height - 4 - ((value - low) / (high - low)) * (height - 8)] as const);
  const line = at.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const last = at[at.length - 1];
  return (
    <svg className="cloud-spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <title>{label}</title>
      <path className="cloud-spark-area" d={`${line} L${last[0].toFixed(1)} ${height - 1} L${at[0][0].toFixed(1)} ${height - 1} Z`} />
      <path className="cloud-spark-line" d={line} />
      <circle className="cloud-spark-dot" cx={last[0]} cy={last[1]} r="2.5" />
    </svg>
  );
}

/** A machine's time: how long it has run, and how long until it is removed or stopped by itself, as text over one bar. */
/** When what a block shows was read. */
export const ReadAt = createContext<number | null>(null);

/** Now, or when the reading was made where that is long ago: a machine deleted since is not "idle for an hour". */
export function useReadNow(): number {
  const at = useContext(ReadAt);
  return at !== null && isOld(at) ? at : Date.now();
}

export function CloudTime({ start, end, noEnd, endTitle }: { start: string | null; end: string | null; noEnd: string; endTitle?: string }) {
  const { t } = useI18n();
  const now = useReadNow();
  const began = start === null ? NaN : Date.parse(start);
  const ends = end === null ? NaN : Date.parse(end);
  const up = Number.isFinite(began) ? Math.max(0, Math.round((now - began) / 1000)) : null;
  const left = Number.isFinite(ends) ? Math.max(0, Math.round((ends - now) / 1000)) : null;
  const total = up !== null && left !== null ? up + left : null;
  const tone = left === null ? 'muted' : left < 15 * 60 ? 'danger' : left < 3600 ? 'warn' : 'ink';
  return (
    <span className="cloud-time" title={endTitle}>
      <span className="cloud-time-text">
        <span>{up === null ? '-' : t.cloud.up(t.running.duration(up))}</span>
        <span className={left === null ? 'cloud-quiet' : `cloud-left is-${tone}`}>{left === null ? noEnd : left === 0 ? t.cloud.dueNow : t.cloud.left(t.running.duration(left))}</span>
      </span>
      {total !== null && total > 0 && up !== null ? (
        <span className={`meter meter-${tone}`} aria-hidden="true"><span className="meter-fill" style={{ width: `${(up / total) * 100}%` }} /></span>
      ) : (
        <span className="meter cloud-meter-open" aria-hidden="true" />
      )}
    </span>
  );
}

/** One machine, in the row format every provider uses; what else there is to it behind "...". */
export function CloudMachine({ tone, status, name, hardware, note, cost, costNote, time, owner, ownerNote, moreLabel, children, after }: {
  tone: CloudTone;
  status: string;
  name: string;
  hardware: string;
  note?: ReactNode;
  cost: ReactNode;
  costNote?: ReactNode;
  time: ReactNode;
  owner: ReactNode;
  ownerNote?: ReactNode;
  moreLabel: string;
  /** Shown when the row is opened. */
  children?: ReactNode;
  /** Dialogs of the row: there whether it is open or not. */
  after?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className={`cloud-machine ${open ? 'is-open' : ''}`}>
      <div className="cloud-machine-line">
        <div className="cloud-cell cloud-machine-name">
          <span className="cloud-machine-title">
            <i className={`cloud-dot is-${tone}`} role="img" aria-label={status} title={status} />
            <strong title={name}>{name}</strong>
            <span className="tag">{hardware}</span>
          </span>
          <span className="cloud-cell-note">{status}{note !== undefined && note !== null && note !== '' && <> {'\u00b7'} {note}</>}</span>
        </div>
        <div className="cloud-cell cloud-machine-cost">
          <span>{cost}</span>
          {costNote !== undefined && costNote !== null && <span className="cloud-cell-note">{costNote}</span>}
        </div>
        <div className="cloud-cell cloud-machine-time">{time}</div>
        <div className="cloud-cell cloud-machine-owner">
          <span>{owner}</span>
          {ownerNote !== undefined && ownerNote !== null && <span className="cloud-cell-note">{ownerNote}</span>}
        </div>
        {children !== undefined ? <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={moreLabel} /> : <span />}
      </div>
      {open && children}
      {after}
    </li>
  );
}

/** The names of the columns of the machine list, once per list. */
export function CloudMachineHead({ first }: { /** What a row is, where it is not a machine. */ first?: string } = {}) {
  const { t } = useI18n();
  return (
    <div className="cloud-machine-line cloud-machine-head" aria-hidden="true">
      <span>{first ?? t.cloud.colMachine}</span>
      <span>{t.cloud.colCost}</span>
      <span>{t.cloud.colTime}</span>
      <span>{t.cloud.colOwner}</span>
      <span />
    </div>
  );
}

/** The machine or job list of a provider, bounded to scroll inside the card with its column header stuck at the top. */
export function CloudMachineList({ first, children }: { /** What a row is, where it is not a machine. */ first?: string; children: ReactNode }) {
  return (
    <div className="cloud-machines-scroll">
      <CloudMachineHead first={first} />
      <ul className="cloud-machines">{children}</ul>
    </div>
  );
}

export interface CloudFold {
  id: string;
  label: string;
  count?: number | string;
  tone?: CloudTone;
  content: ReactNode;
}

/** The secondary material of a provider: one chip each at the foot of its card, one of them open at a time. */
export function CloudFolds({ folds, initial = null }: { folds: CloudFold[]; initial?: string | null }) {
  const [open, setOpen] = useState<string | null>(initial);
  const shown = folds.find((fold) => fold.id === open);
  if (folds.length === 0) {
    return null;
  }
  return (
    <div className="cloud-folds">
      <div className="cloud-fold-chips">
        {folds.map((fold) => (
          <button key={fold.id} type="button" className={`cloud-fold-chip ${fold.id === open ? 'is-open' : ''}`} aria-expanded={fold.id === open} onClick={() => setOpen((value) => (value === fold.id ? null : fold.id))}>
            <svg className="icon cloud-fold-sign" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
              <path d="M5 12h14" />
              <path className="cloud-fold-sign-v" d="M12 5v14" />
            </svg>
            {fold.label}
            {fold.count !== undefined && <span className="cloud-fold-count">{fold.count}</span>}
            {fold.tone !== undefined && fold.tone !== 'muted' && <i className={`cloud-dot is-${fold.tone}`} />}
          </button>
        ))}
      </div>
      {shown !== undefined && <div className="cloud-fold-panel" key={shown.id}>{shown.content}</div>}
    </div>
  );
}

/** A provider: its name, how it stands and its switches in one line, then what it is given to hold. */
export function CloudProvider({ name, pill, tools, children }: { name: string; pill?: ReactNode; tools?: ReactNode; children: ReactNode }) {
  return (
    <section className="cloud-provider" aria-label={name}>
      <header className="cloud-provider-head">
        <div className="cloud-provider-name">
          <h2>{name}</h2>
          {pill}
        </div>
        {tools !== undefined && <div className="cloud-provider-tools">{tools}</div>}
      </header>
      {children}
    </section>
  );
}
