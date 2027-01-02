// Small parts the pages of folders and of programs share: what folds and remembers it, the check
// box, a slider with a comfortable thumb, and the track that is drawn across to confirm a removal.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Dialog } from './App';
import { ActionButton, Icon } from './format';
import { useI18n } from './i18n';

export const gbText = (gb: number | null) => (gb === null ? '—' : gb >= 1024 ? `${(gb / 1024).toFixed(1)} TB` : gb >= 1 ? `${gb.toFixed(gb >= 100 ? 0 : 1)} GB` : gb > 0 ? `${Math.max(1, Math.round(gb * 1024))} MB` : '0');
export const bytesText = (bytes: number | null | undefined) => gbText(bytes === null || bytes === undefined ? null : bytes / 1024 ** 3);
/** The end of a path for a row; the whole of it stands in the title. */
export const tail = (path: string) => {
  const parts = path.split(/[\\/]/).filter(Boolean);
  // As the place itself writes them: a folder in the cloud has no backslashes.
  const between = /^[A-Za-z]:[\\/]|^\\/.test(path) ? '\\' : '/';
  return parts.length <= 4 ? path : [parts[0], '…', ...parts.slice(-3)].join(between);
};
/** The last name of a path. */
export const leaf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** What opens under a row: it grows to its height and goes the same way, and is gone from the page once shut. */
export function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  const [phase, setPhase] = useState<'shut' | 'moving' | 'open'>(open ? 'open' : 'shut');
  const [wide, setWide] = useState(open);
  useEffect(() => {
    if (open === wide && phase !== 'moving') return undefined;
    setPhase('moving');
    // Drawn shut once before it grows, so that the way there is seen.
    const frame = window.requestAnimationFrame(() => window.requestAnimationFrame(() => setWide(open)));
    const timer = window.setTimeout(() => setPhase(open ? 'open' : 'shut'), 320);
    return () => { window.cancelAnimationFrame(frame); window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (phase === 'shut' && !open) return null;
  return <div className={`place-fold ${wide && open ? 'is-open' : ''} ${phase === 'open' && open ? 'is-still' : ''}`}><div>{children}</div></div>;
}

/**
 * A list that keeps its height however long it is: it moves under a slider at its side, and a soft edge says that
 * there is more above or below. A short one is as high as its rows.
 */
export function ScrollArea({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState('');
  const look = () => {
    const at = box.current;
    if (at === null) return;
    const below = at.scrollHeight - at.clientHeight - at.scrollTop > 4;
    setEdge(`${at.scrollTop > 4 ? 'has-above' : ''} ${below ? 'has-below' : ''}`);
  };
  useEffect(() => {
    const seen = new ResizeObserver(look);
    if (box.current !== null) { seen.observe(box.current); if (box.current.firstElementChild !== null) seen.observe(box.current.firstElementChild); }
    return () => seen.disconnect();
  }, []);
  return <div ref={box} className={`scroll-area ${edge}`} role="group" aria-label={label} onScroll={look}><div>{children}</div></div>;
}

/** Whether something is folded, kept in the browser so that it is found as it was left. */
export function useFolded(id: string, initial = false): [boolean, (next: boolean) => void] {
  const key = `acm.fold.${id}`;
  const [folded, setFolded] = useState(() => {
    try { const kept = window.localStorage.getItem(key); return kept === null ? initial : kept === '1'; } catch { return initial; }
  });
  return [folded, (next) => {
    setFolded(next);
    try { window.localStorage.setItem(key, next ? '1' : '0'); } catch { /* Not kept: it still folds. */ }
  }];
}

/** The console's check box with room around it for a finger; a line in it where only some are chosen. */
export function Check({ checked, mixed = false, label, disabled = false, onChange }: { checked: boolean; mixed?: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (box.current !== null) box.current.indeterminate = mixed; }, [mixed]);
  return (
    <span className="check place-check">
      <input ref={box} type="checkbox" checked={checked} disabled={disabled} aria-label={label} onChange={(event) => onChange(event.target.checked)} />
      <span className="check-box" aria-hidden="true"><Icon name={mixed ? 'minus' : 'check'} size={12} /></span>
    </span>
  );
}

/** The arrow that folds a card or a group, turned when it is open. */
export function FoldArrow({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) {
  return <button type="button" className={`btn btn-quiet btn-icon fold-arrow ${open ? 'is-down' : ''}`} aria-expanded={open} aria-label={label} title={label} onClick={onToggle}><Icon name="down" size={15} /></button>;
}

/** A card of the page that can be folded to its head line; it is found again as it was left. */
export function FoldCard({ id, name, pill, tools, children }: { id: string; name: string; pill?: ReactNode; tools?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  const [folded, setFolded] = useFolded(`card.${id}`);
  return (
    <section className={`cloud-provider fold-card ${folded ? 'is-folded' : ''}`} aria-label={name}>
      <header className="cloud-provider-head">
        <div className="cloud-provider-name">
          <h2>{name}</h2>
          {pill}
        </div>
        <div className="cloud-provider-tools">
          {!folded && tools}
          <FoldArrow open={!folded} label={folded ? t.folders.unfold(name) : t.folders.fold(name)} onToggle={() => setFolded(!folded)} />
        </div>
      </header>
      <Fold open={!folded}>{children}</Fold>
    </section>
  );
}

/** How far work in the background is: what is said of it over one slim line. */
export function Progress({ text, note, done, of }: { text: string; note?: string; done: number; of: number }) {
  return (
    <div className="old-progress is-slim" role="status">
      <span>{text}{note !== undefined && <b title={note}>{note}</b>}</span>
      <i><em style={{ width: `${of === 0 ? 0 : Math.min(100, (done / of) * 100)}%` }} /></i>
    </div>
  );
}

const nearest = (steps: number[], value: number) => steps.reduce((best, one, index) => (Math.abs(one - value) < Math.abs(steps[best] - value) ? index : best), 0);

/**
 * A slider: a filled track and a thumb a finger finds. With `steps` it stops only at those values.
 * `onChange` follows the thumb; `onCommit` is told once it is let go (or a key moved it).
 */
export function Slider({ label, value, steps, min = 0, max = 100, step = 1, text, disabled = false, onChange, onCommit }: {
  label: string; value: number; steps?: number[]; min?: number; max?: number; step?: number; /** The value in words, for a reader. */ text?: string; disabled?: boolean;
  onChange: (next: number) => void; onCommit?: (next: number) => void;
}) {
  const box = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;
  const stops = useRef(steps);
  stops.current = steps;
  const low = steps === undefined ? min : 0;
  const high = steps === undefined ? max : steps.length - 1;
  const at = steps === undefined ? Math.max(low, Math.min(high, value)) : nearest(steps, value);
  const read = (raw: string) => (stops.current === undefined ? Number(raw) : stops.current[Number(raw)]);
  useEffect(() => {
    const input = box.current;
    if (input === null) return undefined;
    // The browser's own "change": when the thumb is let go, and after each key.
    const done = () => commit.current?.(read(input.value));
    input.addEventListener('change', done);
    return () => input.removeEventListener('change', done);
  }, []);
  return (
    <span className={`slider ${disabled ? 'is-off' : ''}`} style={{ '--part': high === low ? 0 : (at - low) / (high - low) } as CSSProperties}>
      {steps !== undefined && steps.length <= 16 && <span className="slider-ticks" aria-hidden="true">{steps.map((one, index) => <i key={one} style={{ '--at': index / (steps.length - 1) } as CSSProperties} />)}</span>}
      <input ref={box} type="range" min={low} max={high} step={steps === undefined ? step : 1} value={at} disabled={disabled} aria-label={label} aria-valuetext={text} onChange={(event) => onChange(read(event.target.value))} />
    </span>
  );
}

/** Whether the operator asked their computer for less motion. */
export function useCalm(): boolean {
  const [calm, setCalm] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const heard = () => setCalm(query.matches);
    query.addEventListener('change', heard);
    return () => query.removeEventListener('change', heard);
  }, []);
  return calm;
}

/**
 * A removal is confirmed by drawing the thumb across: nothing goes on a slip of the finger.
 * By keyboard the arrows move it and Enter confirms; where less motion is asked for it is a plain button.
 */
export function SlideConfirm({ label, plain, onConfirm }: { label: string; /** What the plain button says. */ plain: string; onConfirm: () => unknown }) {
  const calm = useCalm();
  const track = useRef<HTMLDivElement>(null);
  const grip = useRef<{ from: number; room: number } | null>(null);
  const [part, setPart] = useState(0);
  const [held, setHeld] = useState(false);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  if (calm) return <ActionButton className="btn btn-destructive" onAction={onConfirm}>{plain}</ActionButton>;
  const fire = async () => {
    if (busy) return;
    setPart(1);
    setBusy(true);
    try { await onConfirm(); } finally { if (live.current) { setBusy(false); setPart(0); } }
  };
  const down = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (busy || track.current === null) return;
    const room = track.current.clientWidth - event.currentTarget.offsetWidth - 6;
    grip.current = { from: event.clientX - part * room, room: Math.max(1, room) };
    event.currentTarget.setPointerCapture(event.pointerId);
    setHeld(true);
  };
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (grip.current !== null) setPart(Math.max(0, Math.min(1, (event.clientX - grip.current.from) / grip.current.room)));
  };
  const up = () => {
    if (grip.current === null) return;
    grip.current = null;
    setHeld(false);
    if (part >= 0.92) void fire(); else setPart(0);
  };
  const key = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (busy) return;
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'End') { event.preventDefault(); void fire(); }
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') { event.preventDefault(); if (part >= 0.74) void fire(); else setPart(part + 0.25); }
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown' || event.key === 'Home') { event.preventDefault(); setPart(event.key === 'Home' ? 0 : Math.max(0, part - 0.25)); }
  };
  return (
    <div ref={track} className={`slide ${held ? 'is-held' : ''} ${busy ? 'is-busy' : ''}`} style={{ '--part': part } as CSSProperties}>
      <span className="slide-fill" aria-hidden="true" />
      <span className="slide-label" aria-hidden="true">{label}</span>
      <button type="button" className="slide-thumb" role="slider" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)} aria-orientation="horizontal"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key} onBlur={() => { if (!busy && grip.current === null) setPart(0); }}>
        <Icon name="down" size={16} />
      </button>
    </div>
  );
}

/** Asks once before something goes for good: what, how much, and the track to draw across. */
export function SlideDialog({ title, message, slide, plain, onConfirm, onClose, children }: { title: string; message: string; slide: string; plain: string; onConfirm: () => unknown; onClose: () => void; children?: ReactNode }) {
  const { t } = useI18n();
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="form">
        <p className="muted">{message}</p>
        {children}
        <div className="form-actions slide-actions">
          <button type="button" className="btn btn-quiet" autoFocus onClick={onClose}>{t.common.cancel}</button>
          <SlideConfirm label={slide} plain={plain} onConfirm={async () => { if ((await onConfirm()) !== false) onClose(); }} />
        </div>
      </div>
    </Dialog>
  );
}
