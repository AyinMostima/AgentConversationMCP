// Backblaze B2 on the Cloud page: the bucket uploads go to first, as a provider in the shared
// anatomy. What it holds and what that costs is in view at once; the uploads AGORA made, the keys
// it lent to machines, a look into the bucket and the bucket's own settings are behind the chips
// at the foot. The key is entered in the settings (CloudSettings) and never comes back from the
// gateway: the state (GET /connectors/b2) holds names, figures and a masked key id only.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type B2Listing, type B2State } from './api';
import { ConfirmDialog, useConsole } from './App';
import { B2Daily, B2ScheduleList, B2StatsView, B2Trend, planCount, planWarns } from './B2Charts';
import { CloudFolds, CloudMeter, CloudProvider, CloudTile, type CloudFold } from './CloudParts';
import { ActionButton, CopyButton, Icon, MoreButton, Pill, formatFullTime, formatTime } from './format';
import { Check } from './PlacesKit';
import { useI18n, type Messages } from './i18n';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** A size as figure and unit. Decimal, as Backblaze counts and bills: 1 TB is 10^12 bytes. */
export function b2Size(bytes: number): [string, string] {
  let value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  let unit = 0;
  while (unit < UNITS.length - 1 && value >= 999.5) {
    value /= 1000;
    unit += 1;
  }
  return [unit === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2), UNITS[unit]];
}
export const b2SizeText = (bytes: number) => b2Size(bytes).join(' ');

export const B2_TONE: Record<string, string> = { ok: 'ok', unchecked: 'muted', not_set_up: 'muted' };

/** What went wrong, in the operator's language where the code is known, with what the gateway said. */
export function b2Problem(error: unknown, t: Messages): { text: string; detail?: string; missing: string[] } {
  if (error instanceof ApiError) {
    const known = t.b2.errors[error.code];
    const missing = Array.isArray(error.details.missing) ? error.details.missing.map(String) : [];
    return known === undefined ? { text: error.message, missing } : { text: known, detail: error.message, missing };
  }
  return { text: error instanceof Error ? error.message : String(error), missing: [] };
}
const said = (error: unknown, t: Messages) => {
  const problem = b2Problem(error, t);
  return problem.detail === undefined ? problem.text : `${problem.text}: ${problem.detail}`;
};

/** Why a removal from the bucket did not happen: one plain sentence where the reason is a known one. */
const wasteSaid = (error: unknown, t: Messages) => (error instanceof ApiError ? t.b2.wasteErrors[error.code] : undefined) ?? said(error, t);

/** Runs a call whose answer is the new state, shows it, and says so; a failure is said and answers undefined. */
export function useB2Change(onState: (next: B2State) => void) {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  return (path: string, body?: object, success?: string): Promise<B2State | undefined> => api.b2(data.service.mcp_url!, path, body).then(
    (next) => {
      onState(next);
      if (success !== undefined) notify('ok', success);
      return next;
    },
    (error: unknown) => {
      notify('danger', said(error, t));
      return undefined;
    },
  );
}

/** The region of the bucket, from where its S3 endpoint is. */
export const b2Region = (endpoint: string | null | undefined) => (endpoint === null || endpoint === undefined ? null : /s3\.([a-z0-9-]+)\./.exec(endpoint)?.[1] ?? null);

type Info = NonNullable<B2State['bucket_info']>;
type Usage = NonNullable<B2State['usage']>;

/** The lifecycle of the bucket in a few words; the rules themselves are behind the Bucket chip. */
function lifecycleBrief(info: Info, t: Messages) {
  const rules = info.lifecycle;
  if (rules.length === 0) return t.b2.lifecycleNone;
  if (rules.length === 1 && rules[0].prefix === '' && rules[0].hide_after_days === null && rules[0].delete_hidden_after_days === 1) return t.b2.lifecycleLast;
  return t.b2.lifecycleRules(rules.length);
}

// The count goes on at the gateway when the page is left: coming back shows it still under way.
let countJob: { since: number; done: Promise<B2State> } | null = null;
// Where the look into the bucket was last, so that closing the chip does not lose the place.
let lastPath = '';

// The first folders have a shade of their own in the bar; the rest share one.
const SHADES = 6;
const FIRST = 6;

/**
 * What takes the space: one bar of the folder looked at, then the folders in it, the largest
 * first. A folder whose own folders were counted opens on a click, down to the third level; a
 * bucket that is one folder opens on that folder.
 */
function Folders({ usage, bucket }: { usage: Usage; bucket: string }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const tree = usage.tree ?? [];
  const below = (path: string) => (path === ''
    ? usage.folders.map((one) => ({ path: one.name, count: one.count, bytes: one.bytes, error: one.error }))
    : tree.filter((one) => one.path.startsWith(`${path}/`) && !one.path.slice(path.length + 1).includes('/')).map((one) => ({ ...one, error: undefined as string | undefined })));
  // One folder that holds nearly all of it says nothing: start inside it.
  const start = (() => {
    let at = '';
    for (;;) {
      const inside = below(at);
      const whole = at === '' ? usage.total.bytes : (at.includes('/') ? tree.find((one) => one.path === at)?.bytes : usage.folders.find((one) => one.name === at)?.bytes) ?? 0;
      if (inside.length === 0 || whole <= 0 || inside[0].bytes / whole < 0.95 || below(inside[0].path).length === 0) return at;
      at = inside[0].path;
    }
  })();
  const [chosen, setChosen] = useState<string | null>(null);
  const here = chosen !== null && (chosen === '' || below(chosen).length > 0) ? chosen : start;
  const folders = below(here).sort((a, b) => b.bytes - a.bytes);
  const whole = here === '' ? usage.total : (here.includes('/') ? tree.find((one) => one.path === here) : usage.folders.find((one) => one.name === here)) ?? usage.total;
  const total = whole.bytes;
  // At the top: the files outside any folder. Further down: what the folders listed do not hold.
  const named = folders.reduce((sum, one) => ({ count: sum.count + one.count, bytes: sum.bytes + one.bytes }), { count: 0, bytes: 0 });
  const loose = here === '' ? usage.loose ?? null : total - named.bytes > 0 ? { count: Math.max(0, whole.count - named.count), bytes: total - named.bytes } : null;
  const count = (value: number) => value.toLocaleString(t.dateLocale);
  const percent = (bytes: number) => {
    const part = total > 0 ? (bytes / total) * 100 : 0;
    return part > 0 && part < 0.1 ? '<0.1%' : `${part >= 10 ? part.toFixed(0) : part.toFixed(1)}%`;
  };
  const largest = Math.max(1, ...folders.map((one) => one.bytes), loose?.bytes ?? 0);
  const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
  // The total counts every folder; only the largest are named.
  const rest = Math.max(0, total - folders.slice(0, SHADES).reduce((sum, one) => sum + one.bytes, 0) - (loose?.bytes ?? 0));
  const parts = [
    ...folders.slice(0, SHADES).map((one, index) => ({ key: one.path, name: leaf(one.path), bytes: one.bytes, shade: String(index) })),
    { key: '/rest', name: t.b2.others, bytes: rest, shade: 'rest' },
    { key: '/loose', name: here === '' ? t.b2.loose : t.b2.looseHere, bytes: loose?.bytes ?? 0, shade: 'loose' },
  ].filter((part) => part.bytes > 0);
  const shown = all ? folders : folders.slice(0, FIRST);
  const line = (name: string, bytes: number) => t.b2.folderLine(name, b2SizeText(bytes), percent(bytes));
  const trail = here.split('/').filter(Boolean);
  const go = (path: string) => { setChosen(path); setAll(false); };
  return (
    <div className="b2-usage">
      <div className="b2-usage-head">
        {tree.length === 0 ? <span>{t.b2.topFolders}</span> : (
          <nav className="b2-trail" aria-label={t.b2.topFolders}>
            <button type="button" className="mono" aria-current={here === '' ? 'page' : undefined} onClick={() => go('')}>{bucket}</button>
            {trail.map((part, index) => {
              const path = trail.slice(0, index + 1).join('/');
              return <button key={path} type="button" aria-current={path === here ? 'page' : undefined} onClick={() => go(path)}><i aria-hidden="true">/</i>{part}</button>;
            })}
            <span className="b2-trail-size">{b2SizeText(total)}</span>
          </nav>
        )}
        <span>{t.b2.foldersOf(shown.length, folders.length)}</span>
      </div>
      {parts.length > 0 && (
        <div className="b2-bar" role="img" aria-label={parts.map((part) => line(part.name, part.bytes)).join('; ')} key={here}>
          {parts.map((part) => <i key={part.key} className={`b2-shade-${part.shade}`} style={{ flexGrow: Math.max(1, Math.round((part.bytes / Math.max(1, total)) * 10000)) }} title={line(part.name, part.bytes)} />)}
        </div>
      )}
      <ul className="cloud-rows">
        {shown.map((folder, index) => {
          const opens = below(folder.path).length > 0;
          const name = (
            <>
              <i className={`b2-swatch b2-shade-${index < SHADES ? index : 'rest'}`} aria-hidden="true" />
              <span>{leaf(folder.path)}</span>
              {opens && <Icon name="down" size={11} />}
              {folder.error !== undefined && <span className="tag b2-tag-warn">{t.b2.folderError}</span>}
            </>
          );
          return (
            <li className="cloud-row b2-row-folder" key={folder.path}>
              {opens
                ? <button type="button" className="b2-name b2-open" title={t.b2.openFolder(folder.path)} onClick={() => go(folder.path)}>{name}</button>
                : <strong className="b2-name" title={folder.error ?? folder.path}>{name}</strong>}
              <CloudMeter value={folder.bytes} max={largest} tone="ink" />
              <span className="b2-num b2-size">{b2SizeText(folder.bytes)}</span>
              <span className="b2-num b2-count">{t.b2.files(count(folder.count))}</span>
              <span className="b2-num b2-share">{percent(folder.bytes)}</span>
            </li>
          );
        })}
        {loose !== null && (
          <li className="cloud-row b2-row-folder">
            <strong className="b2-name"><i className="b2-swatch b2-shade-loose" aria-hidden="true" /><span>{here === '' ? t.b2.loose : t.b2.looseHere}</span></strong>
            <CloudMeter value={loose.bytes} max={largest} tone="muted" />
            <span className="b2-num b2-size">{b2SizeText(loose.bytes)}</span>
            <span className="b2-num b2-count">{t.b2.files(count(loose.count))}</span>
            <span className="b2-num b2-share">{percent(loose.bytes)}</span>
          </li>
        )}
      </ul>
      {folders.length > FIRST && (
        <div className="hpc-foot">
          <button type="button" className="cloud-fold-chip" aria-expanded={all} onClick={() => setAll((value) => !value)}>
            <Icon name={all ? 'minus' : 'plus'} size={12} />
            {all ? t.b2.showFewer : t.b2.showAll(folders.length)}
          </button>
        </div>
      )}
    </div>
  );
}

const UPLOAD_TONE = (state: string) => (/fail|error|refus|^not /i.test(state) ? 'danger' : /^(verified|done|ok|sent|complete)/i.test(state) ? 'ok' : 'muted');

/** What AGORA put into the bucket, the newest first. */
function Uploads({ state }: { state: B2State }) {
  const { t } = useI18n();
  const uploads = [...(state.uploads ?? [])].reverse();
  const uploaded = state.uploaded ?? { count: uploads.length, bytes: 0 };
  if (uploads.length === 0) return <p className="cloud-fold-empty">{t.b2.uploadsEmpty}</p>;
  return (
    <>
      <p className="cloud-fold-note b2-lead">{t.b2.uploadsTotal(uploads.length, uploaded.count, b2SizeText(uploaded.bytes))}</p>
      <ul className="cloud-rows b2-scroll">
        {uploads.map((one, index) => {
          const from = one.source === undefined ? undefined : /^[^:/]+:[^:/]+(?=:)/.exec(one.source)?.[0] ?? one.source.split(':')[0];
          const facts = [one.bytes !== undefined ? b2SizeText(one.bytes) : undefined, one.files !== undefined ? t.b2.files(one.files.toLocaleString(t.dateLocale)) : undefined, from, one.by].filter((part) => part !== undefined && part !== '').join(' \u00b7 ');
          const whole = [one.source, one.through, one.error].filter((part) => part !== undefined && part !== '').join('\n');
          return (
            <li className="cloud-row b2-row-upload" key={`${one.at}-${index}`}>
              <span className="cloud-row-time" title={formatFullTime(one.at, t.dateLocale)}>{formatTime(one.at, t.dateLocale)}</span>
              <span className="mono" title={one.path}>{one.path ?? '-'}</span>
              <span className="cloud-row-facts" title={whole === '' ? facts : whole}>{facts}</span>
              {one.state !== undefined && one.state !== '' ? <Pill tone={UPLOAD_TONE(one.state)}>{t.b2.uploadState[one.state] ?? one.state}</Pill> : <span />}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** The keys AGORA lent to machines, each for one piece of work and a limited time. */
function Keys({ state, onState }: { state: B2State; onState: (next: B2State) => void }) {
  const { t } = useI18n();
  const change = useB2Change(onState);
  const keys = state.lent_keys ?? [];
  return (
    <>
      {keys.length === 0 ? <p className="cloud-fold-empty">{t.b2.keysEmpty}</p> : (
        <ul className="cloud-rows">
          {keys.map((key) => {
            const over = Date.parse(key.expires_at) <= Date.now();
            return (
              <li className="cloud-row b2-row-key" key={key.name}>
                <strong className="b2-name" title={key.purpose}>
                  <span>{key.purpose}</span>
                  {key.prefix !== undefined && <span className="tag mono" title={key.prefix}>{key.prefix}</span>}
                </strong>
                <span className="cloud-row-facts" title={key.name}>{t.b2.keyFacts(key.id, key.by, formatTime(key.made_at, t.dateLocale))}</span>
                <Pill tone={over ? 'warn' : 'muted'}>{over ? t.b2.expired : t.b2.expiresAt(formatTime(key.expires_at, t.dateLocale))}</Pill>
              </li>
            );
          })}
        </ul>
      )}
      <p className="cloud-fold-note b2-foot-note">{t.b2.keysNote}</p>
      <div className="hpc-foot b2-foot-act">
        <ActionButton className="btn btn-quiet btn-sm" disabled={keys.length === 0} onAction={() => change('keys/sweep', undefined, t.b2.swept)}>{t.b2.sweep}</ActionButton>
      </div>
    </>
  );
}

/**
 * A look into the bucket, one level at a time, as far as the gateway sends it. Two things change something, each
 * asked for and confirmed: a folder is copied to Drive as well, or a folder that is waste is removed.
 */
function Browser({ bucket, state, onState }: { bucket: string; state: B2State; onState: (next: B2State) => void }) {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url!;
  // The folder asked to go to Drive as well, until it is confirmed.
  const [toDrive, setToDrive] = useState<string | null>(null);
  // The folder asked to be removed, as it was just counted, until it is confirmed.
  // `only`: how many of the files Drive does not hold the same, or 'unread' when that could not be compared.
  const [waste, setWaste] = useState<{ path: string; files: number; bytes: number; only: number | 'unread' | null } | null>(null);
  const [wasteSure, setWasteSure] = useState(false);
  // What is being removed just now, while the page is used for other things.
  const [going, setGoing] = useState<string[]>([]);
  const [seen, setSeen] = useState<B2Listing | null>(null);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  // The file whose details are out, by its name.
  const [open, setOpen] = useState<string | null>(null);
  // Only the answer to the last question is shown.
  const turn = useRef(0);
  const list = useCallback((path: string) => {
    const mine = ++turn.current;
    setReading(true);
    setProblem(null);
    return api.b2<B2Listing>(mcpUrl, 'list', { path }).then(
      (next) => {
        if (mine !== turn.current) return;
        lastPath = next.path;
        setSeen(next);
        setOpen(null);
      },
      (error: unknown) => { if (mine === turn.current) setProblem(error); },
    ).finally(() => { if (mine === turn.current) setReading(false); });
  }, [api, mcpUrl]);
  useEffect(() => {
    void list(lastPath);
    return () => { turn.current += 1; };
  }, [list]);
  const here = seen?.path ?? '';
  const trail = here.split('/').filter(Boolean);
  const items = seen === null ? [] : [...seen.items].sort((left, right) => Number(right.dir) - Number(left.dir) || left.path.localeCompare(right.path));
  return (
    <div className="hpc-files">
      <nav className="hpc-path" aria-label={t.b2.path}>
        <button type="button" className="btn btn-quiet btn-sm mono" onClick={() => void list('')}>{bucket}</button>
        {trail.map((part, index) => {
          const path = trail.slice(0, index + 1).join('/');
          return <button key={path} type="button" className="btn btn-quiet btn-sm" onClick={() => void list(path)}>/ {part}</button>;
        })}
        {reading && <span className="cloud-quiet" role="status">{t.cloud.reading}</span>}
        {/* What can be done with this folder, apart from the path: the last button of the path stays the folder one is in. */}
        <span className="hpc-path-tools">
        {here !== '' && seen !== null && items.length > 0 && (
          <button type="button" className="btn btn-quiet btn-sm b2-to-drive" title={t.b2.toDriveTitle} onClick={() => setToDrive(here)}><Icon name="send" size={13} />{t.b2.toDrive}</button>
        )}
        {/* Never the bucket or a folder at its top: the gateway refuses those too. */}
        {trail.length >= 2 && seen !== null && items.length > 0 && (
          <ActionButton
            className="btn btn-quiet btn-sm b2-waste"
            title={t.b2.wasteHint}
            disabled={going.some((path) => path === here || here.startsWith(`${path}/`))}
            onAction={() => api.b2<{ preview: { files: number; bytes: number; only_copy?: number; unread?: boolean; note?: string } }>(mcpUrl, 'waste', { path: here }).then(
              (shown) => { setWasteSure(false); setWaste({ path: here, files: shown.preview.files, bytes: shown.preview.bytes, only: shown.preview.unread === true ? 'unread' : typeof shown.preview.only_copy === 'number' ? shown.preview.only_copy : null }); },
              (error: unknown) => notify('danger', wasteSaid(error, t)),
            )}
          ><Icon name="trash" size={13} />{t.b2.waste}</ActionButton>
        )}
        </span>
      </nav>
      {toDrive !== null && (
        <ConfirmDialog
          title={t.b2.toDriveTitle}
          message={t.b2.toDriveMsg(toDrive)}
          confirmLabel={t.b2.toDrive}
          destructive={false}
          onClose={() => setToDrive(null)}
          onConfirm={() => api.b2<{ copy: string }>(mcpUrl, 'to_drive', { path: toDrive }).then(
            (started) => notify('ok', t.b2.toDriveStarted(started.copy)),
            (error: unknown) => notify('danger', said(error, t)),
          )}
        />
      )}
      {waste !== null && (
        <ConfirmDialog
          title={t.b2.wasteTitle}
          message={(waste.only === null ? t.b2.wasteMsg : t.b2.wasteMsgCompared)(`${bucket}/${waste.path}`, waste.files, b2SizeText(waste.bytes))}
          confirmLabel={t.b2.waste}
          blocked={waste.only !== null && waste.only !== 0 && !wasteSure}
          onClose={() => setWaste(null)}
          onConfirm={() => {
            const { path } = waste;
            const above = path.split('/').slice(0, -1).join('/');
            // The dialog closes at once; what became of it is said when it is over.
            const over = (next: string) => {
              setGoing((now) => now.filter((one) => one !== path));
              // Another folder may be shown by now: that one is left as it is.
              if (lastPath === path || lastPath.startsWith(`${path}/`)) void list(next); else if (lastPath === above) void list(above);
              void api.b2State(mcpUrl).then(onState, () => undefined);
            };
            setGoing((now) => [...now, path]);
            notify('ok', t.b2.wasteBegun(path));
            void api.b2<{ removed: { files: number; bytes: number } }>(mcpUrl, 'waste', { path, yes: true, files: waste.files, ...(waste.only === null ? {} : { only_copy: waste.only }), note: 'removed at the console' }).then(
              (done) => { notify('ok', t.b2.wasteDone(done.removed.files, b2SizeText(done.removed.bytes))); over(above); },
              // Some of it may be gone all the same: what is there now is read again, and the account of it.
              (error: unknown) => { notify('danger', wasteSaid(error, t)); over(path); },
            );
          }}
        >
          {/* What Drive does not hold the same goes for good: said in one line, and ticked before the button works. */}
          {waste.only !== null && waste.only !== 0 && (
            <label className="b2-only">
              <Check checked={wasteSure} label={t.b2.wasteOnlyTick} onChange={setWasteSure} />
              <span><b className="store-warn">{waste.only === 'unread' ? t.b2.wasteUnread : t.b2.wasteOnly(waste.only)}</b><small>{t.b2.wasteOnlyTick}</small></span>
            </label>
          )}
        </ConfirmDialog>
      )}
      {problem !== null && <p className="cloud-fold-note hpc-problem" role="alert">{said(problem, t)}</p>}
      {seen === null ? (problem === null && <p className="cloud-fold-empty">{t.cloud.reading}</p>) : items.length === 0 ? <p className="cloud-fold-empty">{t.b2.emptyFolder}</p> : (
        <ul className="cloud-rows hpc-file-list">
          {items.map((item) => {
            const path = here === '' ? item.path : `${here}/${item.path}`;
            if (item.dir) {
              return (
                <li className="cloud-row b2-row-file" key={item.path}>
                  <button type="button" className="hpc-file" title={item.path} onClick={() => void list(path)}><Icon name="folder" size={15} /><span>{item.path}</span></button>
                </li>
              );
            }
            const isOpen = open === item.path;
            return (
              <li className={`cloud-row b2-row-file ${isOpen ? 'is-open' : ''}`} key={item.path}>
                <span className="b2-file" title={item.path}><Icon name="file" size={15} /><span>{item.path}</span></span>
                <span className="cloud-row-time">{item.size !== undefined ? b2SizeText(item.size) : ''}</span>
                <span className="cloud-row-time">{item.at !== undefined ? formatTime(item.at, t.dateLocale) : ''}</span>
                <MoreButton open={isOpen} onToggle={() => setOpen(isOpen ? null : item.path)} label={t.b2.fileDetails(item.path)} />
                {isOpen && (
                  <div className="b2-file-more">
                    <div className="thunder-detail-grid">
                      <span>{t.b2.path}<b className="mono">{path}</b></span>
                      <span>{t.b2.size}<b>{item.size !== undefined ? `${b2SizeText(item.size)} (${item.size.toLocaleString(t.dateLocale)} B)` : '-'}</b></span>
                      <span>{t.b2.modified}<b>{item.at !== undefined ? formatFullTime(item.at, t.dateLocale) : '-'}</b></span>
                      <span>{t.b2.sha1}<b className="mono">{item.sha1 ?? '-'}</b></span>
                    </div>
                    {item.sha1 !== undefined && item.sha1 !== null && <CopyButton text={item.sha1} label={t.b2.sha1} />}
                  </div>
                )}
              </li>
            );
          })}
          {seen.more !== undefined && seen.more > 0 && <li className="cloud-machines-more">{t.b2.moreItems(seen.more)}</li>}
        </ul>
      )}
      {(state.removed?.length ?? 0) > 0 && (
        <section className="b2-removed" aria-label={t.b2.wasteLog}>
          <h4 className="b2-removed-title">{t.b2.wasteLog}</h4>
          <ul className="b2-removed-list">
            {state.removed!.slice(0, 3).map((one) => (
              <li key={`${one.at}${one.path}`} title={one.note}>
                <span className="mono b2-removed-path" title={one.path}>{one.path}</span>
                <span>{t.b2.wasteFacts(one.files, b2SizeText(one.bytes), one.by)}{one.left !== undefined && one.left > 0 && <b className="store-warn b2-removed-left">{t.b2.wasteLeft(one.left)}</b>}</span>
                <time dateTime={one.at}>{formatTime(one.at, t.dateLocale)}</time>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The bucket as Backblaze has it set, the key in use, and what the price is reckoned from. */
function Bucket({ state, onState }: { state: B2State; onState: (next: B2State) => void }) {
  const { openSettings } = useConsole();
  const { t } = useI18n();
  const change = useB2Change(onState);
  const info = state.bucket_info ?? null;
  const time = (iso: string | undefined) => (iso === undefined ? '-' : formatFullTime(iso, t.dateLocale));
  return (
    <div className="b2-detail">
      <div className="thunder-detail-grid">
        <span>{t.b2.bucket}<b className="mono">{state.bucket ?? '-'}</b></span>
        <span>{t.b2.keyId}<b className="mono">{state.key_id ?? '-'}</b></span>
        <span>{t.b2.region}<b>{b2Region(state.endpoint) ?? '-'}</b></span>
        <span>{t.b2.endpoint}<b className="mono">{state.endpoint ?? '-'}</b></span>
        {info !== null && (
          <>
            <span>{t.b2.type}<b>{t.b2.typeOf[info.type] ?? info.type}</b></span>
            <span>{t.b2.encryption}<b>{info.encryption ?? t.b2.off}</b></span>
            <span>{t.b2.objectLock}<b>{info.object_lock ? t.b2.on : t.b2.off}</b></span>
            <span>{t.b2.replication}<b>{info.replication ? t.b2.on : t.b2.off}</b></span>
            {info.revision !== undefined && <span>{t.b2.revision}<b>{info.revision}</b></span>}
          </>
        )}
        <span>{t.b2.savedAt}<b>{time(state.saved_at)}</b></span>
        <span>{t.b2.checkedAt}<b>{time(state.checked?.at)}</b></span>
        <span>{t.b2.lendCheck}<b className={state.lend_check?.state === 'failed' ? 'b2-bad' : undefined}>{state.lend_check === null || state.lend_check === undefined ? t.b2.lendNever : state.lend_check.state === 'ok' ? t.b2.lendOk(formatTime(state.lend_check.at, t.dateLocale)) : t.b2.lendFailed}</b></span>
      </div>
      {state.lend_check?.state === 'failed' && state.lend_check.why !== undefined && <p className="cloud-fold-note hpc-problem" role="alert">{t.b2.errors[state.lend_check.code ?? ''] ?? state.lend_check.why}</p>}
      {info !== null && (
        <div className="b2-lines">
          <span>{t.b2.lifecycle}</span>
          {info.lifecycle.length === 0 ? <p>{t.b2.lifecycleNone}</p> : (
            <ul>{info.lifecycle.map((rule, index) => <li key={`${rule.prefix}-${index}`}>{t.b2.lifecycleRule(rule.prefix, rule.hide_after_days, rule.delete_hidden_after_days)}</li>)}</ul>
          )}
        </div>
      )}
      {state.costs !== null && state.costs !== undefined && (
        <div className="b2-lines">
          <span>{t.b2.price}</span>
          <p>{t.b2.priceLine(state.costs.usd_per_tb ?? 6.95)}</p>
        </div>
      )}
      <div className="thunder-actions hpc-actions">
        <ActionButton className="btn btn-quiet btn-sm" onAction={() => change('check', undefined, t.b2.checked)}>{t.b2.checkAgain}</ActionButton>
        <button type="button" className="btn btn-quiet btn-sm hpc-actions-end" onClick={() => openSettings('cloud', 'b2')}>{t.b2.inSettings}</button>
      </div>
    </div>
  );
}

function Panel({ state, onState }: { state: B2State; onState: (next: B2State) => void }) {
  const { api, data, notify, openSettings } = useConsole();
  const { t } = useI18n();
  const change = useB2Change(onState);
  const mcpUrl = data.service.mcp_url!;
  // When the count under way began; null while there is none.
  const [since, setSince] = useState<number | null>(countJob?.since ?? null);
  const [now, setNow] = useState(() => Date.now());
  const counting = since !== null;
  // A count begun before the page was left: its answer is shown here when it comes.
  useEffect(() => {
    const job = countJob;
    if (job === null) return undefined;
    let here = true;
    void job.done.then((next) => { if (here) onState(next); }, () => undefined).finally(() => { if (here) setSince(null); });
    return () => { here = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (since === null) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  const count = () => {
    if (countJob !== null) return;
    const done = api.b2(mcpUrl, 'count');
    const job = { since: Date.now(), done };
    countJob = job;
    setSince(job.since);
    void done.then(
      (next) => {
        onState(next);
        notify('ok', t.b2.counted);
      },
      (error: unknown) => notify('danger', said(error, t)),
    ).finally(() => {
      if (countJob === job) countJob = null;
      setSince(null);
    });
  };
  const usage = state.usage ?? null;
  const costs = state.costs ?? null;
  const info = state.bucket_info ?? null;
  const keys = state.lent_keys ?? [];
  const uploads = state.uploads ?? [];
  const uploaded = state.uploaded ?? { count: 0, bytes: 0 };
  const region = b2Region(state.endpoint);
  const number = (value: number) => value.toLocaleString(t.dateLocale);
  const [amount, unit] = usage !== null ? b2Size(usage.total.bytes) : ['', ''];
  const expired = keys.filter((key) => Date.parse(key.expires_at) <= Date.now()).length;
  const soonest = keys.map((key) => key.expires_at).sort()[0];
  const last = uploads[uploads.length - 1];
  const failedUploads = uploads.some((one) => one.state !== undefined && UPLOAD_TONE(one.state) === 'danger');
  const none = <span className="cloud-quiet">—</span>;
  const plan = state.schedule ?? null;
  const stats = state.stats ?? null;
  const folds: CloudFold[] = [
    ...(plan !== null ? [{ id: 'plan', label: t.b2.foldPlan, count: planCount(plan) > 0 ? planCount(plan) : undefined, tone: planWarns(plan) ? 'warn' as const : undefined, content: <B2ScheduleList plan={plan} /> }] : []),
    ...(stats !== null ? [{ id: 'stats', label: t.b2.foldStats, content: <B2StatsView stats={stats} /> }] : []),
    { id: 'uploads', label: t.b2.foldUploads, count: uploaded.count > 0 ? uploaded.count : undefined, tone: failedUploads ? 'warn' : undefined, content: <Uploads state={state} /> },
    { id: 'keys', label: t.b2.foldKeys, count: keys.length > 0 ? keys.length : undefined, tone: expired > 0 ? 'warn' : undefined, content: <Keys state={state} onState={onState} /> },
    { id: 'browse', label: t.b2.foldBrowse, content: <Browser bucket={state.bucket ?? ''} state={state} onState={onState} /> },
    { id: 'bucket', label: t.b2.foldBucket, content: <Bucket state={state} onState={onState} /> },
  ];
  return (
    <CloudProvider
      name={t.b2.name}
      pill={<Pill tone={B2_TONE[state.state] ?? 'warn'}>{t.b2.state[state.state] ?? state.state}</Pill>}
      tools={
        <>
          <span className="cloud-switch hpc-read">
            {counting ? t.b2.counting(t.running.duration(Math.max(0, Math.round((now - since) / 1000)))) : usage !== null ? t.b2.countedAt(formatTime(usage.at, t.dateLocale)) : t.b2.neverCounted}
            <button type="button" className="btn btn-quiet btn-sm hpc-icon" disabled={counting} aria-busy={counting} aria-label={t.b2.countNow} title={`${t.b2.countNow}\n${t.b2.countingHint}`} onClick={count}>
              <span className={`cloud-refresh-icon ${counting ? 'is-spinning' : ''}`}><Icon name="restart" size={14} /></span>
            </button>
          </span>
          <ActionButton className="btn btn-quiet btn-sm" onAction={() => change('check', undefined, t.b2.checked)}>{t.b2.check}</ActionButton>
          <button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={t.b2.settingsOf} title={t.b2.settingsOf} onClick={() => openSettings('cloud', 'b2')}><Icon name="sliders" size={15} /></button>
        </>
      }
    >
      <div className="b2-facts">
        <strong className="mono">{state.bucket}</strong>
        {region !== null && <span className="tag" title={state.endpoint ?? undefined}>{region}</span>}
        {info !== null && (
          <>
            <span className={`tag ${info.type === 'allPublic' ? 'b2-tag-warn' : ''}`}><Icon name={info.type === 'allPublic' ? 'globe' : 'lock'} size={11} />{t.b2.typeOf[info.type] ?? info.type}</span>
            <span className={`tag ${info.encryption === null ? 'b2-tag-warn' : ''}`}>{info.encryption === null ? t.b2.notEncrypted : t.b2.encrypted(info.encryption)}</span>
            {info.object_lock && <span className="tag">{t.b2.lockOn}</span>}
            <span className="tag" title={info.lifecycle.map((rule) => t.b2.lifecycleRule(rule.prefix, rule.hide_after_days, rule.delete_hidden_after_days)).join('\n') || undefined}>{lifecycleBrief(info, t)}</span>
          </>
        )}
        {state.lend_check?.state === 'failed' && <span className="tag b2-tag-warn" title={state.lend_check.why}><Icon name="alert" size={11} />{t.b2.lendFailedTag}</span>}
      </div>
      <div className="cloud-tiles">
        <CloudTile label={t.b2.tileStored} value={usage !== null ? amount : none} of={usage !== null ? unit : undefined} sub={usage !== null ? t.b2.files(number(usage.total.count)) : t.b2.neverCounted} />
        <CloudTile label={t.b2.tileCost} value={costs !== null ? `$${costs.storage_usd_month.toFixed(2)}` : none} of={costs !== null ? t.b2.perMonth : undefined} sub={costs !== null ? t.b2.freeEgress(number(costs.free_egress_gb_month)) : t.b2.neverCounted}>
          {costs !== null && <span className="cloud-tile-sub" title={t.b2.priceLine(costs.usd_per_tb ?? 6.95)}>{t.b2.priceBrief(costs.usd_per_tb ?? 6.95)}</span>}
        </CloudTile>
        <CloudTile label={t.b2.tileUploads} value={number(uploaded.count)} of={t.b2.uploadsUnit} sub={uploaded.count > 0 ? b2SizeText(uploaded.bytes) : t.b2.noUploads}>
          {last !== undefined && <span className="cloud-tile-sub">{t.b2.lastUpload(formatTime(last.at, t.dateLocale))}</span>}
        </CloudTile>
        <CloudTile label={t.b2.tileKeys} value={keys.length} warn={expired > 0} sub={expired > 0 ? t.b2.expiredKeys(expired) : soonest === undefined ? t.b2.noKeys : t.b2.nextExpiry(formatTime(soonest, t.dateLocale))} />
      </div>
      {stats !== null && (
        <div className="b2-charts">
          <B2Trend history={state.history ?? []} stats={stats} />
          <B2Daily stats={stats} />
        </div>
      )}
      {counting && <p className="b2-counting" role="status"><span className="thunder-setup-pulse" aria-hidden="true" />{t.b2.countingHint}</p>}
      {usage === null ? (
        <div className="cloud-empty hpc-begin">
          <span>{t.b2.notCounted}</span>
          <button type="button" className="btn btn-sm" disabled={counting} onClick={count}>{t.b2.countFirst}</button>
        </div>
      ) : <Folders usage={usage} bucket={state.bucket ?? ''} />}
      <CloudFolds folds={folds} />
    </CloudProvider>
  );
}

/** Backblaze B2 as a provider. `state` null: not read yet, or not readable. */
export function B2Block({ state, failed, onState }: { state: B2State | null; failed: boolean; onState: (next: B2State) => void }) {
  const { data, openSettings } = useConsole();
  const { t } = useI18n();
  if (state === null) {
    return (
      <CloudProvider name={t.b2.name}>
        <p className="cloud-empty">{data.service.mcp_url === undefined || failed ? t.b2.failed : t.cloud.reading}</p>
      </CloudProvider>
    );
  }
  if (state.state === 'not_set_up') {
    return (
      <CloudProvider name={t.b2.name} pill={<Pill tone="muted">{t.b2.state.not_set_up}</Pill>}>
        <div className="cloud-empty hpc-begin">
          <span>{t.b2.begin}</span>
          <button type="button" className="btn btn-sm" onClick={() => openSettings('cloud', 'b2')}>{t.b2.setUp}</button>
        </div>
      </CloudProvider>
    );
  }
  return <Panel state={state} onState={onState} />;
}
