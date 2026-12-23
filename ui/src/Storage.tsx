// Cloud storage: every place data is kept, on one page. An overview (how much is where, the way
// data takes, what each place allows), then the Backblaze B2 bucket, Google Drive, and the SJTU
// supercomputer's own disks, each a card of the same anatomy as on the Cloud page (see CloudParts).
import type { ReactNode } from 'react';
import type { B2State, StorageAccount, StorageState } from './api';
import { useConsole } from './App';
import { B2Block, b2Size, b2SizeText } from './B2';
import { isOld, useCached } from './cached';
import { CloudFolds, CloudMeter, CloudProvider, CloudTile, type CloudFold } from './CloudParts';
import { Icon, Pill, formatFullTime, formatTime } from './format';
import { useI18n, type Messages } from './i18n';

/** Gibibytes as the platform counts them, in the unit that reads best. */
const gbText = (gb: number) => (gb >= 1024 ? `${(gb / 1024).toFixed(gb >= 10240 ? 1 : 2)} TB` : `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)} GB`);
const meterTone = (used: number, limit: number) => (used / limit > 0.92 ? 'danger' : used / limit > 0.8 ? 'warn' : 'ink');
const CAP_TONE: Record<string, string> = { ok: 'ok', capped: 'warn', unknown: 'muted' };
const COPY_TONE: Record<string, string> = { running: 'ok', waiting: 'warn', done: 'muted', failed: 'danger', stopped: 'muted' };
const HELD_TONE: Record<string, string> = { kept: 'muted', waiting: 'warn', sending: 'ok' };

/** Here alone (also what was given up sending); `held` is a copy of what is elsewhere; the rest waits for Drive. */
const isOnly = (one: { state: string; at?: string }) => !(one.at ?? '').startsWith('b2:') && (one.state === 'kept' || one.state === 'failed' || one.state === 'stopped' || one.state.startsWith('given up'));
const isWaiting = (one: { state: string }) => one.state === 'waiting' || one.state === 'running';

/** A place and path with its end kept: "pi@user:.../work/run/results". The whole of it is in the title. */
const tailPath = (at: string) => {
  const colon = at.indexOf(':');
  const parts = at.slice(colon + 1).split('/').filter(Boolean);
  return parts.length <= 3 ? at : `${at.slice(0, colon + 1)}…/${parts.slice(-3).join('/')}`;
};

const capText = (state: string, t: Messages) => (state === 'capped' ? t.b2.driveCapped : state === 'ok' ? t.b2.driveOk : t.b2.driveUnknown);

/** The way from one place to the next: what goes along it, and how much of it is moving now. */
function Way({ label, title, moving, waiting = 0, both = false }: { label: string; title?: string; moving: number; waiting?: number; /** From the supercomputer: to the bucket and to Drive. */ both?: boolean }) {
  const { t } = useI18n();
  return (
    <div className={`store-way ${moving > 0 ? 'is-moving' : ''} ${waiting > 0 ? 'is-waiting' : ''} ${both ? 'is-both' : ''}`} title={title}>
      <span data-full={title ?? label}>{label}</span>
      <i aria-hidden="true" />
      <em>{moving > 0 || waiting > 0 ? [moving > 0 ? t.b2.moving(moving) : null, waiting > 0 ? t.b2.waiting(waiting) : null].filter(Boolean).join(' · ') : t.b2.idle}</em>
    </div>
  );
}

/** One place on the way data takes: what it is and what it is for, its figure, and what is to be said of it. */
function Stop({ icon, name, role, value, of, text = false, kind, foot, children }: { icon: string; name: string; role: string; value: ReactNode; of?: ReactNode; /** The figure is a phrase, not a number. */ text?: boolean; kind: 'source' | 'bucket' | 'drive' | 'hpc'; /** A second part under a rule: how it stands there now. */ foot?: ReactNode; children?: ReactNode }) {
  return (
    <div className={`store-stop is-${kind}`}>
      <div className="store-stop-main">
        <div className="store-stop-head">
          <span className="store-stop-icon"><Icon name={icon} size={15} /></span>
          <span className="store-stop-name"><b>{name}</b><small>{role}</small></span>
        </div>
        <strong className={`store-stop-value ${text ? 'is-text' : ''}`}>
          {value}
          {of !== undefined && <span className="cloud-of"> {of}</span>}
        </strong>
        {children}
      </div>
      {foot !== undefined && <div className="store-facts">{foot}</div>}
    </div>
  );
}

/** The way data takes, with every place on it: computed, then the bucket, then Drive for what is important; the supercomputer keeps its own. */
function Route({ state, b2 }: { state: StorageState | null; b2: B2State | null }) {
  const { t } = useI18n();
  const s = t.storage;
  const none = <span className="cloud-quiet">—</span>;
  const time = (iso: string | undefined | null) => (iso ? formatTime(iso, t.dateLocale) : '');
  const plan = b2?.schedule ?? null;
  const toBucket = (plan?.syncing?.length ?? 0) + (plan?.ending?.length ?? 0);
  const again = plan?.retrying?.length ?? 0;
  const copies = plan?.to_drive ?? [];
  const running = copies.filter((one) => one.state === 'running').length;
  const queued = copies.filter((one) => one.state === 'waiting').length;
  const pending = plan?.both_pending?.length ?? 0;
  const [amount, unit] = b2?.usage ? b2Size(b2.usage.total.bytes) : ['', ''];
  const about = state?.drive.about ?? null;
  const [driveUsed, driveUnit] = about?.used_bytes != null ? b2Size(about.used_bytes) : ['', ''];
  const cap = state?.drive.cap ?? plan?.drive_cap ?? null;
  const capped = cap?.state === 'capped';
  const accounts = state?.hpc.accounts ?? [];
  // Sub-accounts of one main account share its quota: that disk is counted once.
  const disks = new Map<string, number>();
  for (const one of accounts) {
    if (one.used_gb === null) continue;
    const shared = one.scope === 'account' ? /\/(acct-[^/]+)\//.exec(one.home ?? '')?.[1] : undefined;
    const disk = shared ? `${one.cluster}|${shared}` : one.place;
    disks.set(disk, Math.max(disks.get(disk) ?? 0, one.used_gb));
  }
  const hpcUsed = [...disks.values()].reduce((sum, used) => sum + used, 0);
  const hpcKnown = accounts.some((one) => one.used_gb !== null);
  const near = accounts.filter(filesNear).sort((a, b) => filesShare(b)! - filesShare(a)!);
  const held = state?.held ?? null;
  const kept = held?.kept ?? plan?.kept ?? { count: 0, bytes: 0 };
  // Counted once by the service: a copy that waits and its record are the same thing.
  const waiting = held?.waiting ?? plan?.waiting_for_drive ?? { count: 0, bytes: 0 };
  return (
    <div className="store-route" role="group" aria-label={t.b2.flow}>
      <Stop kind="source" icon="bolt" name={t.b2.flowCompute} role={t.b2.flowComputeSub} text value={plan !== null ? t.b2.jobsNow(toBucket) : none}>
        {again > 0 && <span className="store-stop-line store-warn">{t.b2.retryNow(again)}</span>}
      </Stop>
      <Way label={t.b2.wayAll} moving={toBucket} waiting={again} />
      <Stop kind="bucket" icon="cloud" name="Backblaze B2" role={s.roleFirst} value={b2?.usage ? amount : none} of={b2?.usage ? unit : undefined}>
        <span className="store-stop-line">{b2?.usage ? t.b2.files(b2.usage.total.count.toLocaleString(t.dateLocale)) : b2?.state === 'not_set_up' ? s.notSetUp : t.b2.neverCounted}</span>
        {(b2?.costs || b2?.stats) && <span className="store-stop-line">{[b2?.costs ? s.perMonth(`$${b2.costs.storage_usd_month.toFixed(2)}`) : null, b2?.stats ? t.b2.todayIn(b2SizeText(b2.stats.day.bytes)) : null].filter(Boolean).join(' · ')}</span>}
      </Stop>
      <Way label={t.b2.wayImportant} moving={running} waiting={queued} />
      <Stop kind="drive" icon="folder" name="Google Drive" role={t.b2.flowDriveSub} value={about?.used_bytes != null ? driveUsed : none} of={about?.used_bytes != null ? (about.total_bytes ? `${driveUnit} / ${b2SizeText(about.total_bytes)}` : driveUnit) : undefined}
        foot={(
          <>
            <span className={`store-fact is-${CAP_TONE[cap?.state ?? 'unknown'] ?? 'muted'}`}>
              <small>{s.tileToday}</small>
              <b className="has-dot">{capText(cap?.state ?? 'unknown', t)}</b>
              <em>{capped && state?.drive.cap.small_ok_at ? s.capSmall : capped && cap?.since ? t.b2.cappedSince(time(cap.since)) : state !== null ? s.driveDaily(state.limits.drive.upload_per_day_gb) : ''}</em>
            </span>
            <span className={`store-fact ${waiting.count > 0 ? 'is-warn' : ''}`}>
              <small>{s.waitingForDrive}</small>
              <b>{waiting.count > 0 ? `${waiting.count} ${s.items}` : s.nothingWaits}</b>
              <em>{[waiting.count === 0 ? null : waiting.bytes > 0 ? b2SizeText(waiting.bytes) : s.sizeUnknown, state !== null && state.copies.running > 0 ? s.copiesRunning(state.copies.running) : null, pending > 0 ? t.b2.bothPending(pending) : null].filter(Boolean).join(' · ')}</em>
            </span>
          </>
        )}
      >
        {about?.used_bytes != null && about.total_bytes ? <CloudMeter value={about.used_bytes} max={about.total_bytes} tone={meterTone(about.used_bytes, about.total_bytes)} label={s.usedOf(b2SizeText(about.used_bytes), b2SizeText(about.total_bytes))} /> : null}
        <span className="store-stop-line">{state === null ? '' : !state.drive.set_up ? s.notSetUp : about?.free_bytes != null ? s.freeLeft(b2SizeText(about.free_bytes)) : about?.error ? s.aboutFailed : s.aboutAsking}</span>
      </Stop>
      <Stop kind="hpc" icon="terminal" name={s.hpcName} role={t.b2.flowHpcSub} value={hpcKnown ? gbText(hpcUsed).split(' ')[0] : none} of={hpcKnown ? gbText(hpcUsed).split(' ')[1] : undefined}>
        <span className={`store-stop-line ${near.length > 0 ? 'store-warn' : ''}`}>{accounts.length === 0 ? s.noAccounts : near.length > 0 ? s.filesNearly(near[0].title, Math.floor(filesShare(near[0])! * 100)) : s.accountsCount(accounts.length)}</span>
        <span className="store-stop-line">{kept.count > 0 ? s.keptOnly(kept.count, b2SizeText(kept.bytes)) : s.nothingKept}</span>
      </Stop>
      <Way both label={t.b2.wayImportant} title={t.b2.wayHpc} moving={copies.filter((one) => one.from !== 'b2' && one.state === 'running').length} waiting={waiting.count} />
    </div>
  );
}

/** One line of a cell of the sheet: a figure, and what is to be said of it. Where a place is several (the supercomputer's platforms), `tag` says which. */
function Spec({ tag, value, note, warn = false }: { tag?: string; value: ReactNode; note?: ReactNode; warn?: boolean }) {
  return (
    <span className="store-spec">
      {tag !== undefined && <i>{tag}</i>}
      <b>{value}</b>
      {note !== undefined && note !== null && note !== '' && <small className={warn ? 'store-warn' : undefined}>{note}</small>}
    </span>
  );
}

/** What one place allows, as a column of the sheet: one cell per line of the sheet, then what AGORA does there. */
function SheetColumn({ icon, name, labels, cells, rule, warn }: { /** The same sign as on the way above. */ icon: string; name: string; labels: string[]; cells: ReactNode[]; rule: ReactNode; warn?: string }) {
  return (
    <section className={`store-sheet-col ${warn !== undefined ? 'is-warn' : ''}`} aria-label={name}>
      <h4 className="store-sheet-head"><span className="store-stop-icon"><Icon name={icon} size={13} /></span>{name}{warn !== undefined && <span className="store-sheet-flag">{warn}</span>}</h4>
      {cells.map((cell, index) => (
        <div className="store-sheet-cell" key={labels[index]}>
          <span className="store-sheet-key">{labels[index]}</span>
          <div className="store-sheet-value">{cell}</div>
        </div>
      ))}
      <div className="store-sheet-cell is-rule">
        <span className="store-sheet-key">{labels[cells.length]}</span>
        <p className="store-sheet-value">{rule}</p>
      </div>
    </section>
  );
}

/** What each place allows, side by side: daily uploads, speed, file size, cost, and what AGORA does there. */
function Limits({ state, b2 }: { state: StorageState; b2: B2State | null }) {
  const { t } = useI18n();
  const s = t.storage;
  const limits = state.limits;
  const speed = b2?.stats?.bytes_per_second;
  const capped = state.drive.cap.state === 'capped';
  const relay = state.hpc.relay;
  const cpu = state.hpc.login_cpu;
  const clusters = [...new Map(state.hpc.accounts.map((one) => [one.cluster, one])).values()];
  // Each account has its own count of files: for a platform the fullest one is shown, so that one near its limit is never the one left out.
  const fullest = clusters.map((shown) => state.hpc.accounts.filter((one) => one.cluster === shown.cluster).reduce((most, one) => ((filesShare(one) ?? -1) > (filesShare(most) ?? -1) ? one : most), shown));
  // One platform needs no name before its figures: the column's head says it.
  const tag = (one: StorageAccount) => (clusters.length > 1 ? one.title : undefined);
  const scope = (one: StorageAccount) => (one.scope === 'account' ? s.scopeAccount : one.scope === 'user' ? s.scopeUser : s.scopeNone);
  const sameScope = clusters.every((one) => scope(one) === scope(clusters[0]));
  const measured = clusters.some((one) => one.relay_mb_per_sec !== null);
  const none = <span className="cloud-quiet">—</span>;
  // Under the figures, not under the names before them.
  const note = `store-spec-note ${clusters.length > 1 ? 'is-tagged' : ''}`;
  const labels = [s.colUpload, s.colSpeed, s.colFile, s.colCost, s.colRule];
  return (
    <div className="store-sheet" style={{ ['--store-rows' as string]: labels.length + 1 }}>
      <div className="store-sheet-rail" aria-hidden="true">
        <span />
        {labels.map((label) => <span key={label}>{label}</span>)}
      </div>
      <SheetColumn
        icon="cloud" name="Backblaze B2" labels={labels} rule={s.b2Rule}
        cells={[
          <Spec value={s.noDailyLimit} note={s.b2Calls} />,
          speed !== undefined ? <Spec value={`${b2SizeText(speed)}/s`} note={s.measured7} /> : <Spec value={s.noThrottle} note={s.notMeasured} />,
          <Spec value={`${limits.b2.max_file_tb} TB`} note={s.b2Parts(limits.b2.part_mb[0], limits.b2.part_mb[1] / 1000)} />,
          <Spec value={s.b2Price(limits.b2.storage_usd_tb_month)} note={s.b2Free(limits.b2.free_storage_gb, limits.b2.free_egress_times_stored, limits.b2.egress_usd_gb)} />,
        ]}
      />
      <SheetColumn
        icon="folder" name="Google Drive" labels={labels} rule={s.driveRule(state.copies.resend_minutes ?? 30)} warn={capped ? t.b2.driveCapped : undefined}
        cells={[
          <Spec value={s.driveDaily(limits.drive.upload_per_day_gb)} warn={capped} note={capped ? s.driveCappedNow(state.drive.cap.since ? formatTime(state.drive.cap.since, t.dateLocale) : '') : s.driveDailyNote} />,
          relay !== null && relay.enabled ? <Spec value={s.relayLanes(relay.transfers)} note={s.relayChunk(relay.chunk_mb)} /> : <Spec value={s.viaMount} note={s.relayOff} />,
          <Spec value={`${limits.drive.max_file_tb} TB`} note={s.driveFileNote} />,
          <Spec value={s.driveCost} note={state.drive.about?.total_bytes ? s.driveTotal(b2SizeText(state.drive.about.total_bytes)) : s.driveTotalUnknown} />,
        ]}
      />
      <SheetColumn
        icon="terminal" name={clusters.length === 1 ? `${s.hpcName} ${clusters[0].title}` : s.hpcName} labels={labels} rule={clusters.length === 0 ? s.hpcNone : s.hpcRule}
        warn={fullest.some(filesNear) ? s.filesNearly(fullest.filter(filesNear).sort((a, b) => filesShare(b)! - filesShare(a)!)[0].title, Math.floor(Math.max(...fullest.filter(filesNear).map((one) => filesShare(one)!)) * 100)) : undefined}
        cells={clusters.length === 0 ? [none, none, none, none] : [
          <Spec value={s.noDailyLimit} note={cpu !== null ? s.loginCpu(cpu.used, cpu.budget) : s.loginLight} />,
          <>
            {clusters.map((one) => <Spec key={one.cluster} tag={tag(one)} value={one.relay_mb_per_sec !== null ? `${one.relay_mb_per_sec.toFixed(one.relay_mb_per_sec >= 10 ? 0 : 1)} MB/s` : none} />)}
            <small className={note}>{measured ? s.toRelay : s.notMeasured}</small>
            {clusters.some((one) => one.b2_way !== null) && <small className={note}>{clusters.every((one) => one.b2_way !== 'server') ? s.b2Straight : s.b2ByServer}</small>}
          </>,
          <>
            {fullest.map((one) => <Spec key={one.cluster} tag={tag(one)} value={one.max_files !== null ? s.maxFiles(one.max_files.toLocaleString(t.dateLocale)) : s.noFileLimit} warn={filesNear(one)} note={filesShare(one) !== null ? s.filesUsed(Math.floor(filesShare(one)! * 100)) : undefined} />)}
            <small className={note}>{s.hpcFileNote}</small>
          </>,
          <>
            {clusters.map((one) => <Spec key={one.cluster} tag={tag(one)} value={one.limit_gb !== null ? s.quotaOf(gbText(one.limit_gb)) : s.quotaUnknown} note={sameScope ? undefined : scope(one)} />)}
            {sameScope && <small className={note}>{scope(clusters[0])}</small>}
          </>,
        ]}
      />
    </div>
  );
}

/** The overview: the way data takes with how much is at each place, then what each place allows. */
function Overview({ state, b2 }: { state: StorageState | null; b2: B2State | null }) {
  const { t } = useI18n();
  const s = t.storage;
  return (
    <CloudProvider name={s.overview} pill={state !== null ? <Pill tone={CAP_TONE[state.drive.cap.state] ?? 'muted'}>{s.drivePill(capText(state.drive.cap.state, t))}</Pill> : undefined}>
      <div className="store-overview">
        <figure className="store-well">
          <figcaption>{t.b2.flow}</figcaption>
          <Route state={state} b2={b2} />
          <p className="store-well-note">{t.b2.rule}</p>
        </figure>
        {state !== null && (
          <>
            <h3 className="store-part">{s.limitsTitle}</h3>
            <Limits state={state} b2={b2} />
          </>
        )}
      </div>
    </CloudProvider>
  );
}

/** Google Drive: how full it is, whether it takes uploads today, and what waits for it. */
function DriveBlock({ state }: { state: StorageState }) {
  const { openSettings } = useConsole();
  const { t } = useI18n();
  const s = t.storage;
  const { drive, copies, held } = state;
  const about = drive.about;
  const none = <span className="cloud-quiet">—</span>;
  const time = (iso: string | undefined | null) => (iso ? formatTime(iso, t.dateLocale) : '');
  const waiting = held.items.filter(isWaiting);
  const moves = copies.items.filter((one) => one.b2 === undefined);
  const busy = moves.filter((one) => one.state === 'running' || one.state === 'waiting');
  const next = moves.filter((one) => one.retry_at !== undefined).map((one) => one.retry_at!).sort()[0];
  const [used, usedUnit] = about?.used_bytes != null ? b2Size(about.used_bytes) : ['', ''];
  const [free, freeUnit] = about?.free_bytes != null ? b2Size(about.free_bytes) : ['', ''];
  const folds: CloudFold[] = [
    {
      id: 'copies', label: s.foldCopies, count: busy.length > 0 ? busy.length : undefined, tone: busy.some((one) => one.state === 'waiting') ? 'warn' : undefined,
      content: moves.length === 0 ? <p className="cloud-fold-empty">{s.noCopies}</p> : (
        <ul className="cloud-rows b2-scroll">
          {moves.map((one) => (
            <li className="cloud-row b2-row-plan" key={one.id} title={one.error ?? one.progress}>
              <Pill tone={COPY_TONE[one.state] ?? 'muted'}>{s.copyState[one.state] ?? one.state}</Pill>
              <span className="mono" title={one.drive}>{one.drive}</span>
              <span className="cloud-row-facts" title={one.there}>{[one.direction === 'from_drive' ? s.fromDrive : one.from === 'b2' ? t.b2.fromBucket : one.from, one.through, one.by, one.id].filter(Boolean).join(' · ')}</span>
              <span className="cloud-row-time">{one.state === 'waiting' && one.retry_at ? t.b2.retryAt(time(one.retry_at)) : time(one.ended_at ?? one.started_at)}</span>
            </li>
          ))}
        </ul>
      ),
    },
    {
      id: 'held', label: s.foldWaiting, count: waiting.length > 0 ? waiting.length : undefined, tone: waiting.length > 0 ? 'warn' : undefined,
      content: waiting.length === 0 ? <p className="cloud-fold-empty">{s.nothingWaits}</p> : (
        <ul className="cloud-rows b2-scroll">
          {waiting.map((one) => (
            <li className="cloud-row b2-row-plan" key={one.id} title={one.note ?? one.source}>
              <Pill tone={HELD_TONE[one.state] ?? 'warn'}>{s.heldState[one.state] ?? one.state}</Pill>
              <span className="mono" title={one.for_drive}>{one.for_drive ?? one.id}</span>
              <span className="cloud-row-facts" title={one.at}>{[one.bytes !== undefined ? b2SizeText(one.bytes) : undefined, one.files !== undefined ? t.b2.files(one.files.toLocaleString(t.dateLocale)) : undefined, one.at].filter(Boolean).join(' · ')}</span>
              <span className="cloud-row-time">{one.since ? t.b2.sinceTime(time(one.since)) : ''}</span>
            </li>
          ))}
        </ul>
      ),
    },
    {
      id: 'facts', label: s.foldDriveFacts,
      content: (
        <div className="thunder-detail-grid">
          <span>{s.remote}<b className="mono">{drive.remote ?? '—'}</b></span>
          <span>{s.dailyLimit}<b>{s.driveDaily(state.limits.drive.upload_per_day_gb)}</b></span>
          <span>{s.fileLimit}<b>{`${state.limits.drive.max_file_tb} TB`}</b></span>
          <span>{s.capChecked}<b>{drive.cap.checked_at ? formatFullTime(drive.cap.checked_at, t.dateLocale) : '—'}</b></span>
          <span>{s.capHow}<b>{drive.cap.how ?? '—'}</b></span>
          {drive.cap.was_capped !== undefined && <span>{s.capBefore}<b>{drive.cap.was_capped}</b></span>}
          <span>{s.trashed}<b>{about?.trashed_bytes != null ? b2SizeText(about.trashed_bytes) : '—'}</b></span>
          <span>{s.aboutAt}<b>{about?.at ? formatFullTime(about.at, t.dateLocale) : '—'}</b></span>
          {about?.error !== undefined && <span>{s.aboutError}<b className="b2-bad">{about.error}</b></span>}
        </div>
      ),
    },
  ];
  return (
    <CloudProvider
      name="Google Drive"
      pill={<Pill tone={drive.set_up ? CAP_TONE[drive.cap.state] ?? 'muted' : 'muted'}>{drive.set_up ? capText(drive.cap.state, t) : s.notSetUp}</Pill>}
      tools={<button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={s.driveSettings} title={s.driveSettings} onClick={() => openSettings('cloud', 'drive')}><Icon name="sliders" size={15} /></button>}
    >
      {!drive.set_up ? (
        <div className="cloud-empty hpc-begin">
          <span>{s.driveNotSetUp}</span>
          <button type="button" className="btn btn-sm" onClick={() => openSettings('cloud', 'drive')}>{s.openSettings}</button>
        </div>
      ) : (
        <>
          <div className="cloud-tiles">
            <CloudTile label={s.tileUsed} value={about?.used_bytes != null ? used : none} of={about?.used_bytes != null ? usedUnit : undefined} sub={about?.total_bytes ? s.ofTotal(b2SizeText(about.total_bytes)) : about?.error ? s.aboutFailed : about === null ? s.aboutAsking : s.driveTotalUnknown}>
              {about?.used_bytes != null && about.total_bytes ? <CloudMeter value={about.used_bytes} max={about.total_bytes} tone={meterTone(about.used_bytes, about.total_bytes)} label={s.usedOf(b2SizeText(about.used_bytes), b2SizeText(about.total_bytes))} /> : null}
            </CloudTile>
            <CloudTile label={s.tileFree} value={about?.free_bytes != null ? free : none} of={about?.free_bytes != null ? freeUnit : undefined} sub={about?.trashed_bytes ? s.inTrash(b2SizeText(about.trashed_bytes)) : s.noTrash} />
            <CloudTile label={s.tileToday} value={drive.cap.state === 'capped' ? s.capFull : drive.cap.state === 'ok' ? s.capOpen : s.capUnknown} warn={drive.cap.state === 'capped'} sub={drive.cap.state === 'capped' && drive.cap.small_ok_at ? s.capSmall : drive.cap.state === 'capped' && drive.cap.since ? s.cappedSince(time(drive.cap.since)) : s.driveDaily(state.limits.drive.upload_per_day_gb)}>
              {drive.cap.checked_at !== undefined && <span className="cloud-tile-sub" title={drive.cap.how}>{s.checkedAt(time(drive.cap.checked_at))}</span>}
            </CloudTile>
            <CloudTile label={s.tileWaiting} value={held.waiting.count} of={s.items} warn={held.waiting.count > 0} sub={held.waiting.bytes > 0 ? b2SizeText(held.waiting.bytes) : held.waiting.count > 0 ? s.sizeUnknown : s.nothingWaits}>
              {next !== undefined && <span className="cloud-tile-sub">{t.b2.retryAt(time(next))}</span>}
            </CloudTile>
          </div>
          <p className="b2-rule">{s.driveNote(copies.resend_minutes ?? 30)}</p>
          <CloudFolds folds={folds} />
        </>
      )}
    </CloudProvider>
  );
}

/** One account's disk on the supercomputer. */
/** How much of the number of files an account may hold is used (0..1), where both are read; from 90 % it is said. */
const filesShare = (one: StorageAccount): number | null => (one.files !== null && one.max_files !== null && one.max_files > 0 ? one.files / one.max_files : null);
const filesNear = (one: StorageAccount): boolean => (filesShare(one) ?? 0) >= 0.9;

function AccountRow({ one }: { one: StorageAccount }) {
  const { t } = useI18n();
  const s = t.storage;
  return (
    <li className="cloud-row store-row-account">
      <strong className="b2-name"><span>{one.title}</span><span className="tag">{one.label}</span></strong>
      {one.used_gb !== null && one.limit_gb !== null
        ? <CloudMeter value={one.used_gb} max={one.limit_gb} tone={meterTone(one.used_gb, one.limit_gb)} label={s.usedOf(gbText(one.used_gb), gbText(one.limit_gb))} />
        : <CloudMeter value={0} max={1} tone="ink" />}
      <span className="b2-num" title={one.home ?? undefined}><b className="b2-size">{one.used_gb !== null ? gbText(one.used_gb) : '—'}</b>{one.limit_gb !== null ? ` / ${gbText(one.limit_gb)}` : ''}</span>
      <span className={`b2-num ${filesNear(one) ? 'store-warn' : ''}`} title={one.max_files !== null ? s.maxFiles(one.max_files.toLocaleString(t.dateLocale)) : undefined}>{one.files !== null ? `${t.b2.files(one.files.toLocaleString(t.dateLocale))}${filesShare(one) !== null ? ` · ${Math.floor(filesShare(one)! * 100)}%` : ''}` : s.quotaUnknown}</span>
      <span className={`b2-num ${one.kept.count > 0 ? 'store-warn' : ''}`}>{one.kept.count > 0 ? s.keptOnly(one.kept.count, b2SizeText(one.kept.bytes)) : s.nothingKept}</span>
    </li>
  );
}

/** The SJTU supercomputer's own disks: each account's quota, and the results that are kept there alone. */
function HpcStoreBlock({ state }: { state: StorageState }) {
  const { openSettings } = useConsole();
  const { t } = useI18n();
  const s = t.storage;
  const { accounts, relay, login_cpu: cpu } = state.hpc;
  const kept = state.held.items.filter(isOnly);
  const moves = state.copies.items.filter((one) => one.b2 !== undefined);
  const busy = moves.filter((one) => one.state === 'running' || one.state === 'waiting');
  const time = (iso: string | undefined) => (iso ? formatTime(iso, t.dateLocale) : '');
  const folds: CloudFold[] = [
    {
      id: 'kept', label: s.foldKept, count: kept.length > 0 ? kept.length : undefined,
      content: kept.length === 0 ? <p className="cloud-fold-empty">{s.nothingKeptLong}</p> : (
        <>
          <ul className="cloud-rows b2-scroll">
            {kept.map((one) => (
              <li className="cloud-row b2-row-plan" key={one.id} title={one.note ?? one.source}>
                <Pill tone="muted">{s.heldState.kept}</Pill>
                <span className="mono" title={one.at}>{one.at ? tailPath(one.at) : one.id}</span>
                <span className="cloud-row-facts" title={one.for_drive}>{[one.bytes !== undefined ? b2SizeText(one.bytes) : undefined, one.files !== undefined ? t.b2.files(one.files.toLocaleString(t.dateLocale)) : undefined, one.for_drive].filter(Boolean).join(' · ')}</span>
                <span className="cloud-row-time">{one.since ? t.b2.sinceTime(time(one.since)) : ''}</span>
              </li>
            ))}
          </ul>
          <p className="cloud-fold-note b2-foot-note">{s.keptNote}</p>
        </>
      ),
    },
    {
      id: 'b2', label: s.foldB2Copies, count: busy.length > 0 ? busy.length : undefined,
      content: moves.length === 0 ? <p className="cloud-fold-empty">{s.noB2Copies}</p> : (
        <ul className="cloud-rows b2-scroll">
          {moves.map((one) => (
            <li className="cloud-row b2-row-plan" key={one.id} title={one.error ?? one.check ?? one.progress}>
              <Pill tone={COPY_TONE[one.state] ?? 'muted'}>{s.copyState[one.state] ?? one.state}</Pill>
              <span className="mono" title={one.b2}>{one.b2}</span>
              <span className="cloud-row-facts" title={one.there}>{[one.direction === 'from_b2' ? s.fromB2 : s.toB2, one.from, one.check, one.by, one.id].filter(Boolean).join(' · ')}</span>
              <span className="cloud-row-time">{time(one.ended_at ?? one.started_at)}</span>
            </li>
          ))}
        </ul>
      ),
    },
    {
      id: 'relay', label: s.foldRelay,
      content: relay === null ? <p className="cloud-fold-empty">{s.relayNone}</p> : (
        <div className="thunder-detail-grid">
          <span>{s.relayState}<b>{relay.enabled ? s.relayStates[relay.state] ?? relay.state : s.relayOff}</b></span>
          <span>{s.relayMode}<b>{relay.mode === 'always' ? s.relayAlways : s.relayFallback}</b></span>
          <span>{s.relayLanesLabel}<b>{s.relayLanes(relay.transfers)}</b></span>
          <span>{s.relayChunkLabel}<b>{`${relay.chunk_mb} MB`}</b></span>
          <span>{s.relayMemory}<b>{relay.memory_mb !== null ? `${relay.memory_mb.toLocaleString(t.dateLocale)} MB` : '—'}</b></span>
          <span>{s.relayChecked}<b>{relay.checked_at ? formatFullTime(relay.checked_at, t.dateLocale) : '—'}</b></span>
          {accounts.filter((one) => one.relay_mb_per_sec !== null).map((one) => <span key={one.place}>{s.speedFrom(one.title)}<b>{`${one.relay_mb_per_sec!.toFixed(1)} MB/s`}</b></span>)}
          {cpu !== null && <span>{s.loginCpuLabel}<b>{s.loginCpu(cpu.used, cpu.budget)}</b></span>}
        </div>
      ),
    },
  ];
  return (
    <CloudProvider
      name={s.hpcStore}
      pill={accounts.length > 0 ? <Pill tone={state.held.kept.count > 0 ? 'warn' : 'ok'}>{state.held.kept.count > 0 ? s.keptOnly(state.held.kept.count, b2SizeText(state.held.kept.bytes)) : s.nothingKept}</Pill> : <Pill tone="muted">{s.noAccounts}</Pill>}
      tools={<button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={s.hpcSettings} title={s.hpcSettings} onClick={() => openSettings('hpc')}><Icon name="sliders" size={15} /></button>}
    >
      {accounts.length === 0 ? (
        <p className="cloud-empty">{state.hpc.on ? s.hpcNoAccounts : s.hpcOff}</p>
      ) : (
        <ul className="cloud-rows store-accounts">
          {accounts.map((one) => <AccountRow key={one.place} one={one} />)}
        </ul>
      )}
      <p className="b2-rule">{s.hpcNote}</p>
      <CloudFolds folds={folds} />
    </CloudProvider>
  );
}

export function StorageView() {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const s = t.storage;
  const mcpUrl = data.service.mcp_url;
  const b2 = useCached<B2State>(
    mcpUrl === undefined ? undefined : `b2:${mcpUrl}`,
    mcpUrl === undefined ? undefined : () => api.b2State(mcpUrl),
  );
  const stores = useCached<StorageState>(
    mcpUrl === undefined ? undefined : `storage:${mcpUrl}`,
    mcpUrl === undefined ? undefined : () => api.storageState(mcpUrl),
  );
  const state = stores.value;
  const loading = b2.loading || stores.loading;
  const failed = b2.failed || stores.failed;
  // The button asks Drive anew as well, which the minute's reading does not.
  const refreshAll = async () => {
    if (mcpUrl === undefined) return;
    const results = await Promise.allSettled([b2.refresh(), api.storageRefresh(mcpUrl).then((next) => stores.put(next))]);
    if (results.some((result) => result.status === 'rejected')) notify('danger', t.cloud.refreshFailed);
  };
  const ats = [b2.at, stores.at].filter((at): at is number => at !== null);
  const old = isOld(ats.length === 0 ? null : Math.min(...ats));
  const updated = ats.length === 0 ? null : new Date(Math.min(...ats)).toLocaleTimeString(t.dateLocale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const summary = [
    b2.value?.usage ? t.b2.summary(b2SizeText(b2.value.usage.total.bytes)) : null,
    state?.drive.about?.used_bytes != null ? s.sumDrive(b2SizeText(state.drive.about.used_bytes)) : null,
    state !== null && state.drive.set_up ? s.sumCap(capText(state.drive.cap.state, t)) : null,
    state !== null && state.held.kept.count > 0 ? s.sumKept(state.held.kept.count) : null,
    state !== null && state.held.waiting.count > 0 ? s.sumWaiting(state.held.waiting.count) : null,
  ].filter((part) => part !== null);
  return (
    <main className="page sheet page-desk">
      <div className="page-inner cloud-page">
        <header className="page-head">
          <div>
            <h1>{s.title}</h1>
            <p>{summary.length > 0 ? summary.join(' \u00b7 ') : s.subtitle}</p>
          </div>
          <div className="cloud-head-tools">
            {updated !== null && <span className={failed || old ? 'cloud-stale' : undefined} title={failed ? t.cloud.refreshFailed : undefined}>{old ? t.cloud.updatedOld(updated) : t.cloud.updated(updated)}</span>}
            <button type="button" className="btn btn-sm cloud-refresh" disabled={loading} onClick={() => void refreshAll()}>
              <span className={`cloud-refresh-icon ${loading ? 'is-spinning' : ''}`}><Icon name="restart" size={14} /></span>
              {t.cloud.refresh}
            </button>
          </div>
        </header>
        <Overview state={state} b2={b2.value} />
        <B2Block state={b2.value} failed={b2.failed} onState={b2.put} />
        {state !== null && <DriveBlock state={state} />}
        {state !== null && <HpcStoreBlock state={state} />}
      </div>
    </main>
  );
}
