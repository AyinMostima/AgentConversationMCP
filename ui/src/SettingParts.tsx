// What the settings that come in groups of lines are built from.
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { useBusy } from './format';
import { useI18n } from './i18n';

/** A group of settings that belong together. `id`: where a link from another page leads to. */
export function Group({ id, title, hint, tools, children }: { id?: string; title: string; hint: string; tools?: ReactNode; children: ReactNode }) {
  return (
    <section className="setting-group" id={id === undefined ? undefined : `set-${id}`} aria-label={title}>
      <header className="setting-group-head">
        <div>
          <h2>{title}</h2>
          <p>{hint}</p>
        </div>
        {tools}
      </header>
      <div className="setting-group-body">{children}</div>
    </section>
  );
}

/** One setting: its name, what it does or how it stands, and its control. */
export function Row({ title, note, children, marks, below }: { title: ReactNode; note: ReactNode; children?: ReactNode; marks?: ReactNode; below?: ReactNode }) {
  return (
    <div className="setting-line">
      <div className="setting-line-text">
        <strong>{title}</strong>
        <p>{note}</p>
        {marks}
      </div>
      <div className="setting-line-act">{children}</div>
      {below}
    </div>
  );
}

/** A line of figures that belong together, side by side under short names. */
export function FieldRow({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="setting-line" role="group" aria-label={title}>
      <div className="setting-line-text">
        <strong>{title}</strong>
        {note !== undefined && <p>{note}</p>}
      </div>
      <div className="hpc-limit-fields">{children}</div>
    </div>
  );
}

const AMOUNT_RULE = /^\d+(\.\d{0,2})?$/;

/** An amount of money, entered in place: Enter saves, Esc leaves it. `save` answers undefined when it failed. */
export function AmountField({ sign, was, label, save, onClose }: { sign: string; was: number | null; label: string; save: (amount: number) => Promise<unknown>; onClose: () => void }) {
  const { t } = useI18n();
  const [amount, setAmount] = useState('');
  const [busy, track] = useBusy();
  const text = amount.trim();
  const valid = AMOUNT_RULE.test(text);
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (valid && !busy) void track(save(Number(text))).then((next) => { if (next !== undefined) onClose(); });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };
  return (
    <label className={`cloud-balance-field ${text !== '' && !valid ? 'is-invalid' : ''}`}>
      <span aria-hidden="true">{sign}</span>
      <input type="text" inputMode="decimal" autoComplete="off" autoFocus value={amount} placeholder={Math.max(0, was ?? 0).toFixed(2)} aria-label={label} title={t.cloud.balanceKeys} aria-invalid={text !== '' && !valid} disabled={busy} onChange={(event) => setAmount(event.target.value)} onKeyDown={onKey} />
    </label>
  );
}
