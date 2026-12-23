// Cloud compute: the two SJTU clusters, Google Colab and Thunder Compute on one page (where
// results are kept is the Storage page), in one form. Each provider is a card with the same anatomy (see CloudParts). All states are kept across page switches:
// the page shows what it read last at once, reads again every minute while it is in view,
// and when the operator asks.
import { useState } from 'react';
import type { B2State, ColabAccount, ColabJob, ColabRuntime, ColabState, HpcState, ThunderState } from './api';
import { ConfirmDialog, useConsole } from './App';
import { b2SizeText } from './B2';
import { isOld, useCached } from './cached';
import { CloudFolds, CloudMachine, CloudMachineList, CloudMeter, CloudMix, CloudProvider, CloudSpark, CloudTile, CloudTime, ReadAt, type CloudFold } from './CloudParts';
import { ActionButton, Icon, Pill, formatTime } from './format';
import { HpcBlock } from './Hpc';
import { useI18n } from './i18n';
import { ThunderBlock } from './Thunder';

// What the running view says of Colab; null where the app is not installed or nothing recent is known.
interface ColabRead {
  colab: ColabState | null;
}

const going = (job: ColabJob) => job.state === 'waiting' || job.state === 'trying';

/** One Colab runtime in the shared machine row. */
function RuntimeRow({ runtime, account }: { runtime: ColabRuntime; account: ColabAccount | undefined }) {
  const { t } = useI18n();
  return (
    <CloudMachine
      tone={runtime.stopping === true ? 'warn' : 'ok'}
      status={runtime.stopping === true ? t.cloud.stStopping : t.cloud.stRunning}
      name={runtime.name}
      hardware={`${runtime.hardware}${runtime.high_mem === true ? '+' : ''}`}
      note={runtime.region ?? undefined}
      cost={runtime.per_hour !== null ? t.cloud.unitsRate(runtime.per_hour) : '-'}
      costNote={runtime.spent !== undefined && runtime.spent !== null ? t.cloud.soFar(t.cloud.unitsOf(runtime.spent)) : undefined}
      time={
        <CloudTime
          start={runtime.started_at}
          end={runtime.auto_stop_at}
          noEnd={t.running.colabNoAutoStop}
          endTitle={runtime.auto_stop_at === null ? undefined : t.running.colabAutoStop(formatTime(runtime.auto_stop_at, t.dateLocale))}
        />
      }
      owner={account?.account ?? runtime.account}
      ownerNote={runtime.managed ? t.running.colabManaged : t.cloud.startedElsewhere}
      moreLabel={t.thunder.details}
    >
      <div className="thunder-instance-detail">
        <div className="thunder-detail-grid">
          <span>{t.cloud.endpoint}<b className="mono">{runtime.endpoint}</b></span>
          <span>{t.cloud.hardware}<b>{[runtime.hardware, runtime.gpu, runtime.high_mem === true ? t.cloud.highMem : null].filter((part) => part !== undefined && part !== null && part !== '').join(' \u00b7 ')}</b></span>
          <span>{t.cloud.region}<b>{runtime.region ?? '-'}</b></span>
          <span>{t.cloud.autoStop}<b>{runtime.auto_stop_at === null ? t.running.colabNoAutoStop : formatTime(runtime.auto_stop_at, t.dateLocale)}</b></span>
          <span>{t.cloud.forwards}<b>{runtime.forwards}</b></span>
          <span>{t.cloud.account}<b>{account?.account ?? runtime.account}{runtime.on_active_account ? ` \u00b7 ${t.running.colabActive}` : ''}</b></span>
        </div>
      </div>
    </CloudMachine>
  );
}

/** The accounts of Colab: what each has, how its balance went, and what it spends. */
function AccountList({ accounts }: { accounts: ColabAccount[] }) {
  const { t } = useI18n();
  return (
    <ul className="cloud-rows">
      {accounts.map((account) => {
        const trend = account.trend ?? [];
        return (
          <li className="cloud-row cloud-row-account" key={account.id}>
            <strong>
              {account.account}
              {account.active && <span className="tag">{t.running.colabActive}</span>}
            </strong>
            <span className="cloud-row-spark">
              {trend.length > 1 && <CloudSpark points={trend} width={96} height={22} label={t.running.colabTrendAria((trend[trend.length - 1][0] - trend[0][0]) / 3600, trend[0][1], trend[trend.length - 1][1])} />}
            </span>
            <span className="cloud-row-facts">
              {[
                account.per_hour !== null && account.per_hour > 0 ? t.running.colabRate(account.per_hour, account.hours_left ?? null) : t.running.colabIdle,
                account.runtimes !== null && account.runtimes > 0 ? t.running.colabRuntimes(account.runtimes) : null,
                account.stale === true ? t.cloud.stale : null,
              ].filter((part) => part !== null).join(' \u00b7 ')}
            </span>
            {account.balance !== null ? <Pill tone={account.balance <= 0 ? 'danger' : account.balance < 20 ? 'warn' : 'muted'}>{t.running.colabUnitsOf(account.balance)}</Pill> : <span />}
          </li>
        );
      })}
    </ul>
  );
}

/** Standing work of the service on Colab: grabs, keep-alives and sign-ins, each with its stop control. */
function JobList({ jobs, local, onStop }: { jobs: ColabJob[]; local: boolean; onStop: (job: ColabJob) => void }) {
  const { t } = useI18n();
  return (
    <ul className="cloud-rows">
      {jobs.map((job) => (
        <li key={job.id} className={`cloud-row cloud-row-job ${going(job) ? '' : 'is-over'}`} title={job.last?.note ?? job.last?.code}>
          <strong>{job.kind === 'grab' ? t.running.colabGrab((job.hardware ?? []).join(' / '), job.name ?? '') : job.kind === 'auth' ? t.running.colabAuth(job.what ?? '', job.runtime ?? '', job.mode) : t.running.colabKeep(job.runtime ?? '')}</strong>
          <span className="cloud-row-facts">
            {job.kind === 'auth' ? t.running.colabAuthBy(job.by ?? '-', formatTime(job.started_at, t.dateLocale)) : t.running.colabJobBy(job.by ?? '-', job.attempts, formatTime(job.until, t.dateLocale))}
            {(going(job) || job.kind === 'auth') && job.last !== undefined ? ` \u00b7 ${job.last.code}` : ''}
          </span>
          <Pill tone={job.state === 'got' ? 'ok' : going(job) ? 'muted' : job.state === 'failed' || job.state === 'ended' || job.state === 'needs_user' ? 'danger' : 'warn'}>
            {(job.kind === 'auth' ? t.running.colabAuthState[job.state] : undefined) ?? t.running.colabJobState[job.state] ?? job.state}
          </Pill>
          {going(job) && local ? <ActionButton className="btn btn-quiet btn-sm" onAction={() => onStop(job)}>{t.running.colabJobStop}</ActionButton> : <span />}
        </li>
      ))}
    </ul>
  );
}

/** Google Colab as a provider. `read` null: not read yet. */
function ColabBlock({ read, failed, onRefresh }: { read: ColabRead | null; failed: boolean; onRefresh: () => Promise<void> }) {
  const { api, data, run, openSettings } = useConsole();
  const { t } = useI18n();
  // Asked first: whoever started the job counts on it going on.
  const [stopping, setStopping] = useState<ColabJob | null>(null);
  const mcpUrl = data.service.mcp_url;
  // The gateway is on another port: reachable from the machine the service runs on only.
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const colab = read?.colab ?? null;
  if (colab === null) {
    return (
      <CloudProvider name={t.cloud.colabName}>
        <p className="cloud-empty">{read !== null ? t.cloud.colabAbsent : failed ? t.cloud.colabFailed : t.cloud.reading}</p>
      </CloudProvider>
    );
  }
  const state = colab.app.running !== true ? { tone: 'warn', text: t.running.colabNotRunning }
    : colab.app.control !== 'on' ? { tone: 'warn', text: t.running.colabControlOff }
    // Read-only is what the app said; where it could not tell yet, the next reading does.
    : colab.app.changes === 'off' ? { tone: 'muted', text: t.running.colabChangesOff }
    : { tone: 'ok', text: t.running.colabReady };
  const jobs = colab.jobs ?? [];
  const accounts = colab.accounts ?? [];
  const runtimes = colab.runtimes ?? [];
  const recent = [...(colab.recent ?? [])].reverse();
  const total = colab.runtimes_total ?? runtimes.length;
  const units = colab.units;
  // What all accounts spent over the time the app has readings of (the longest of them).
  const spends = accounts.flatMap((account) => (account.spent !== undefined && account.spent.units !== null && account.spent.hours !== null ? [{ units: account.spent.units, hours: account.spent.hours }] : []));
  const spentHours = Math.max(0, ...spends.map((spend) => spend.hours));
  const spent = spends.reduce((sum, spend) => sum + spend.units, 0);
  const balance = units?.balance ?? null;
  const perHour = units?.per_hour ?? null;
  // The balance line of the account in use, else of whichever has one.
  const trend = (accounts.find((account) => account.active && (account.trend?.length ?? 0) > 2) ?? accounts.find((account) => (account.trend?.length ?? 0) > 2))?.trend;
  const activeJobs = jobs.filter(going).length;
  const refresh = () => onRefresh().catch(() => undefined);
  const folds: CloudFold[] = [
    ...(accounts.length > 0 ? [{ id: 'accounts', label: t.cloud.accounts, count: accounts.length, content: <AccountList accounts={accounts} /> }] : []),
    ...(jobs.length > 0 ? [{ id: 'jobs', label: t.running.colabJobs, count: activeJobs > 0 ? `${activeJobs} / ${jobs.length}` : jobs.length, tone: jobs.some((job) => job.state === 'needs_user') ? 'warn' as const : undefined, content: <JobList jobs={jobs} local={local} onStop={setStopping} /> }] : []),
    ...(recent.length > 0 ? [{
      id: 'recent',
      label: t.thunder.activityTitle,
      count: recent.length,
      tone: recent.some((entry) => !entry.ok) ? 'warn' as const : undefined,
      content: (
        <ul className="cloud-rows">
          {recent.map((entry, index) => (
            <li className="cloud-row cloud-row-log" key={`${entry.at}-${index}`}>
              <span className="cloud-row-time">{formatTime(entry.at, t.dateLocale)}</span>
              <span className="mono">{entry.tool.replace(/^colab_call:/, '').replace(':', ' ')}</span>
              <span className="cloud-row-facts">{[entry.by, entry.detail].filter((part) => part !== undefined && part !== '').join(' \u00b7 ')}</span>
              {entry.ok ? <span /> : <Pill tone="danger">{entry.code ?? t.running.colabRefused}</Pill>}
            </li>
          ))}
        </ul>
      ),
    }] : []),
  ];
  return (
    <CloudProvider
      name={t.cloud.colabName}
      pill={<Pill tone={state.tone}>{state.text}</Pill>}
      tools={
        <>
          {local && colab.app.running !== true && <ActionButton className="btn btn-quiet btn-sm" onAction={() => run(() => api.colabPlayground(mcpUrl, true), t.running.colabOpened).then(refresh)}>{t.running.colabOpen}</ActionButton>}
          <button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={t.cloud.colabSettings} title={t.cloud.colabSettings} onClick={() => openSettings('cloud', 'colab')}><Icon name="sliders" size={15} /></button>
        </>
      }
    >
      {colab.app.next_step !== undefined && <p className="cloud-hint">{colab.app.next_step}</p>}
      <div className="cloud-tiles">
        <CloudTile
          label={t.cloud.tileRate}
          value={perHour !== null ? perHour.toFixed(1) : '-'}
          of={t.cloud.unitsPerHour}
          sub={perHour !== null && perHour > 0 && spentHours > 0 ? t.cloud.avgRate((spent / spentHours).toFixed(1), spentHours.toFixed(0)) : perHour !== null && perHour > 0 ? undefined : t.cloud.notSpending}
        >
          {/* Now against the average of the hours the app has readings of. */}
          {perHour !== null && spentHours > 0 && spent > 0 && <CloudMeter value={perHour} max={Math.max(perHour, spent / spentHours) * 1.25} tone="ink" label={t.cloud.rateNowVsAvg(perHour.toFixed(1), (spent / spentHours).toFixed(1))} />}
        </CloudTile>
        <CloudTile
          label={t.cloud.tileBalance}
          value={balance !== null ? balance.toFixed(1) : '-'}
          of={t.running.colabUnit}
          sub={units?.stale === true ? t.cloud.stale : units !== undefined && units.hours_left !== null ? t.cloud.lastsFor(t.running.colabHours(units.hours_left)) : t.cloud.notSpending}
          alert={balance !== null && balance <= 0}
        >
          {trend !== undefined && <CloudSpark points={trend} label={t.running.colabTrendAria((trend[trend.length - 1][0] - trend[0][0]) / 3600, trend[0][1], trend[trend.length - 1][1])} />}
        </CloudTile>
        <CloudTile
          label={t.cloud.tileMachines}
          value={total}
          sub={total === 0 ? t.running.colabNoRuntimes : t.cloud.onAccounts(new Set(runtimes.map((runtime) => runtime.account)).size)}
        >
          <CloudMix kinds={runtimes.map((runtime) => runtime.hardware)} />
        </CloudTile>
        <CloudTile
          label={spentHours > 0 ? t.cloud.tileSpentHours(Math.round(spentHours)) : t.cloud.tileSpent24}
          value={spentHours > 0 ? spent.toFixed(1) : '-'}
          of={t.running.colabUnit}
          sub={spentHours > 0 && balance !== null && spent + balance > 0 ? t.cloud.shareOfBalance(Math.round((spent / (spent + balance)) * 100)) : undefined}
        >
          {/* Colab has no cap: the bar is what went, of what was there when the readings began. */}
          {spentHours > 0 && balance !== null && spent + balance > 0 && <CloudMeter value={spent} max={spent + balance} tone="ink" />}
        </CloudTile>
      </div>
      {runtimes.length === 0 ? (
        <p className="cloud-empty">{total > 0 ? t.running.colabMore(total) : t.running.colabNoRuntimes}</p>
      ) : (
        <CloudMachineList>
          {runtimes.map((runtime) => <RuntimeRow key={runtime.endpoint} runtime={runtime} account={accounts.find((account) => account.id === runtime.account)} />)}
          {total > runtimes.length && <li className="cloud-machines-more">{t.running.colabMore(total - runtimes.length)}</li>}
        </CloudMachineList>
      )}
      <CloudFolds folds={folds} initial={activeJobs > 0 ? 'jobs' : null} />
      {stopping !== null && mcpUrl !== undefined && (
        <ConfirmDialog
          title={t.running.colabJobStopTitle}
          message={stopping.kind === 'grab' ? t.running.colabJobStopGrab((stopping.hardware ?? []).join(' / ')) : stopping.kind === 'auth' ? t.running.colabJobStopAuth(stopping.runtime ?? '') : t.running.colabJobStopKeep(stopping.runtime ?? '')}
          confirmLabel={t.running.colabJobStop}
          onClose={() => setStopping(null)}
          onConfirm={() => run(() => api.stopColabJob(mcpUrl, stopping.id), t.running.colabJobStopped).then(refresh)}
        />
      )}
    </CloudProvider>
  );
}

export function CloudView() {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url;
  const colab = useCached<ColabRead>('cloud:colab', () => api.running().then((view) => ({ colab: view.load.colab ?? null })));
  const thunder = useCached<ThunderState>(
    mcpUrl === undefined ? undefined : `thunder:${mcpUrl}`,
    mcpUrl === undefined ? undefined : () => api.thunderState(mcpUrl),
  );
  const hpc = useCached<HpcState>(
    mcpUrl === undefined ? undefined : `hpc:${mcpUrl}`,
    mcpUrl === undefined ? undefined : () => api.hpcState(mcpUrl),
  );
  const b2 = useCached<B2State>(
    mcpUrl === undefined ? undefined : `b2:${mcpUrl}`,
    mcpUrl === undefined ? undefined : () => api.b2State(mcpUrl),
  );
  const b2State = b2.value;
  const b2Refresh = b2.refresh;
  const hpcState = hpc.value;
  const hpcRefresh = hpc.refresh;
  const colabRefresh = colab.refresh;
  const thunderRefresh = thunder.refresh;
  const loading = colab.loading || thunder.loading || hpc.loading || b2.loading;
  const failed = colab.failed || thunder.failed || hpc.failed || b2.failed;
  // The button reads all again, and says so when one of them could not be read.
  const refreshAll = async () => {
    const results = await Promise.allSettled([colabRefresh(), thunderRefresh(), hpcRefresh(), b2Refresh()]);
    if (results.some((result) => result.status === 'rejected')) {
      notify('danger', t.cloud.refreshFailed);
    }
  };
  // The oldest of the readings: the page is no newer than that.
  const ats = [colab.at, thunder.at, hpc.at, b2.at].filter((at): at is number => at !== null);
  const old = isOld(ats.length === 0 ? null : Math.min(...ats));
  const updated = ats.length === 0 ? null : new Date(Math.min(...ats)).toLocaleTimeString(t.dateLocale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const colabState = colab.value?.colab ?? null;
  const thunderState = thunder.value;
  const machines = (colabState === null ? 0 : colabState.runtimes_total ?? colabState.runtimes?.length ?? 0) + (thunderState?.used.instances ?? 0);
  const platforms = (hpcState?.platforms ?? []).filter((one) => one.enabled && one.accounts.length > 0);
  const hpcRate = platforms.reduce((sum, one) => sum + one.used.yuan_per_hour, 0);
  const hpcJobs = platforms.reduce((sum, one) => sum + one.used.jobs, 0);
  const summary = [
    b2State?.usage !== undefined && b2State.usage !== null ? t.b2.summary(b2SizeText(b2State.usage.total.bytes)) : null,
    colabState !== null || thunderState !== null ? t.cloud.machinesRunning(machines) : null,
    colabState?.units !== undefined && colabState.units.per_hour !== null ? t.cloud.colabRate(colabState.units.per_hour.toFixed(1)) : null,
    thunderState !== null ? t.cloud.thunderRate(`$${(thunderState.used.per_hour_usd ?? thunderState.used.per_hour ?? 0).toFixed(2)}`) : null,
    platforms.length > 0 ? t.hpc.summary(hpcJobs, `¥${hpcRate.toFixed(2)}`) : null,
  ].filter((part) => part !== null);
  return (
    <main className="page sheet page-desk">
      <div className="page-inner cloud-page">
        <header className="page-head">
          <div>
            <h1>{t.cloud.title}</h1>
            <p>{summary.length > 0 ? summary.join(' \u00b7 ') : t.cloud.subtitle}</p>
          </div>
          <div className="cloud-head-tools">
            {updated !== null && <span className={failed || old ? 'cloud-stale' : undefined} title={failed ? t.cloud.refreshFailed : undefined}>{old ? t.cloud.updatedOld(updated) : t.cloud.updated(updated)}</span>}
            <button type="button" className="btn btn-sm cloud-refresh" disabled={loading} onClick={() => void refreshAll()}>
              <span className={`cloud-refresh-icon ${loading ? 'is-spinning' : ''}`}><Icon name="restart" size={14} /></span>
              {t.cloud.refresh}
            </button>
          </div>
        </header>
        <ReadAt.Provider value={hpc.at}>
          {(['pi', 'siyuan'] as const).map((name) => <HpcBlock key={name} name={name} state={hpcState} failed={hpc.failed} onState={hpc.put} onRefresh={async () => { await hpcRefresh(); }} />)}
        </ReadAt.Provider>
        <ReadAt.Provider value={colab.at}>
          <ColabBlock read={colab.value} failed={colab.failed} onRefresh={async () => { await colabRefresh(); }} />
        </ReadAt.Provider>
        <ReadAt.Provider value={thunder.at}>
          <ThunderBlock state={thunderState} failed={thunder.failed} onRefresh={async () => { await thunderRefresh(); }} />
        </ReadAt.Provider>
      </div>
    </main>
  );
}
