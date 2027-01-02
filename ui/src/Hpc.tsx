// The SJTU supercomputer on the Cloud compute page: each cluster (pi 2.0, Siyuan-1) a provider of
// its own in the shared anatomy. Its jobs are the machines; queues with their prices, how
// the logins stand, files, Drive copies and activity are behind the chips at the foot. This page is
// for watching and for work; what is set up once is in HpcSettings.
// The state comes from GET /connectors/hpc on the gateway.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { CodeSourceSummary, HpcCopy, HpcFiles, HpcJob, HpcJobDetail, HpcPlace, HpcPlatform, HpcPreset, HpcQuota, HpcState, HpcSubmitted } from './api';
import { ConfirmDialog, Dialog, useConsole } from './App';
import { useCached } from './cached';
import { CloudFolds, CloudMachine, CloudMachineList, CloudMeter, CloudMix, CloudProvider, CloudTile, CloudTime, useReadNow, type CloudFold } from './CloudParts';
import { ActionButton, Icon, MoreButton, Pill, SubmitButton, formatBytes, formatTime, useBusy } from './format';
import { HELD, LOGIN_TONE, UNDER_WAY, notRemoved, useChange, yuan } from './HpcShared';
import { useI18n } from './i18n';

interface BlockProps {
  state: HpcState;
  platform: HpcPlatform;
  /** Takes the answer of a change as the new state. */
  onState: (next: HpcState) => void;
  onRefresh: () => Promise<void>;
}

const size = (gb: number) => (gb >= 1000 ? `${(gb / 1024).toFixed(2)} TB` : `${Number(gb.toFixed(1))} GB`);

/** When the platform was last read, and the button that reads it again. */
function ReadAgain({ platform, onState }: { platform: HpcPlatform; onState: (next: HpcState) => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const [busy, track] = useBusy();
  const reading = busy || platform.accounts.some((one) => one.reading);
  const read = () => void track(change(() => api.hpc(data.service.mcp_url!, 'POST', 'refresh', { platform: platform.name })));
  return (
    <span className="cloud-switch hpc-read">
      {reading ? t.hpc.reading : platform.read_at === null ? t.hpc.neverRead : t.hpc.readAt(formatTime(platform.read_at, t.dateLocale))}
      <button type="button" className="btn btn-quiet btn-sm hpc-icon" disabled={reading} aria-label={t.hpc.readNow} title={platform.accounts.some((one) => one.connected) ? t.hpc.readNow : t.hpc.readLogin} onClick={read}>
        <span className={`cloud-refresh-icon ${reading ? 'is-spinning' : ''}`}><Icon name="restart" size={14} /></span>
      </button>
    </span>
  );
}

function Tiles({ state, platform }: { state: HpcState; platform: HpcPlatform }) {
  const { openSettings } = useConsole();
  const { t } = useI18n();
  const { used, limits, usage } = platform;
  // The balance of the account work goes to when none is named.
  const shown = platform.accounts.find((one) => one.id === platform.used_by_default) ?? platform.accounts[0];
  const balance = shown?.balance ?? null;
  const gone = balance !== null && balance.estimate_yuan <= 0;
  const priced = usage.month.unpriced.length === 0;
  return (
    <div className="cloud-tiles">
      <CloudTile label={t.cloud.tileRate} value={yuan(used.yuan_per_hour)} of={t.cloud.perHourUnit} sub={used.unpriced ? t.hpc.someUnpriced : used.running === 0 ? t.cloud.notSpending : t.hpc.coresNow(used.cpus, used.gpus)}>
        {limits.max_cpus !== null && <CloudMeter value={used.cpus} max={limits.max_cpus} label={t.hpc.coresOf(used.cpus, limits.max_cpus)} />}
      </CloudTile>
      <CloudTile
        label={platform.accounts.length > 1 && shown !== undefined ? `${t.cloud.tileBalance} · ${shown.label}` : t.cloud.tileBalance}
        value={balance === null ? <span className="cloud-quiet">—</span> : yuan(Math.max(0, balance.estimate_yuan))}
        sub={balance === null ? (state.portal.state === 'signing_in' ? t.hpc.portalSigningIn : t.hpc.balanceUnknown) : gone ? t.cloud.balanceGone : balance.unpriced.length > 0 ? t.hpc.balanceUnpriced : balance.hours_left !== null ? t.cloud.lastsShort(t.running.colabHours(balance.hours_left)) : t.cloud.notSpending}
        alert={gone}
        warn={!gone && balance !== null && balance.hours_left !== null && balance.hours_left < 24}
      >
        {balance !== null && balance.from === 'page' && state.portal.state !== 'signed_out' ? (
          balance.settled_until
            ? <span className="cloud-tile-sub" title={`${t.hpc.balanceSettledHint(yuan(balance.since_yuan ?? 0))} ${t.hpc.balanceFromPage(formatTime(balance.entered_at, t.dateLocale))}`}>{t.hpc.balanceSettled(yuan(balance.entered_yuan), balance.settled_until)}</span>
            : <span className="cloud-tile-sub">{t.hpc.balanceFromPage(formatTime(balance.entered_at, t.dateLocale))}</span>
        ) : shown !== undefined && (state.portal.state === 'signed_out' || (balance === null && state.portal.state !== 'signing_in')) && (
          <div className="hpc-balance-ways">
            <button type="button" className={`cloud-fold-chip hpc-go ${state.portal.state === 'signed_out' ? 'is-warn' : ''}`} onClick={() => openSettings('hpc')}>{state.portal.state === 'signed_out' ? t.hpc.portalAgain : t.hpc.balanceSet}<Icon name="down" size={12} /></button>
          </div>
        )}
      </CloudTile>
      <CloudTile label={t.hpc.tileJobs} value={used.running} of={limits.max_jobs !== null ? `/ ${limits.max_jobs}` : undefined} sub={used.pending > 0 ? t.hpc.waiting(used.pending) : used.jobs === 0 ? t.hpc.noJobs : undefined}>
        <CloudMix kinds={platform.jobs.filter((job) => job.state !== 'PENDING').map((job) => job.queue)} />
      </CloudTile>
      <CloudTile
        label={t.hpc.tileMonth}
        value={usage.month.yuan > 0 && priced ? yuan(usage.month.yuan) : usage.month.core_hours.toFixed(1)}
        of={usage.month.yuan > 0 && priced ? undefined : t.hpc.coreHours}
        sub={[usage.month.yuan > 0 ? (priced ? `${usage.month.core_hours.toFixed(1)} ${t.hpc.coreHours}` : t.hpc.atLeast(yuan(usage.month.yuan))) : null, usage.month.gpu_hours > 0 ? `${usage.month.gpu_hours.toFixed(1)} ${t.hpc.gpuHours}` : null].filter((part) => part !== null).join(' · ') || undefined}
      >
        {limits.month_yuan !== null && limits.month_yuan > 0 ? <CloudMeter value={usage.month.yuan} max={limits.month_yuan} label={t.cloud.meterOf(yuan(usage.month.yuan), yuan(limits.month_yuan))} />
          : limits.month_core_hours !== null && limits.month_core_hours > 0 ? <CloudMeter value={usage.month.core_hours} max={limits.month_core_hours} label={t.cloud.meterOf(usage.month.core_hours.toFixed(1), limits.month_core_hours.toString())} /> : null}
      </CloudTile>
    </div>
  );
}

/** A job in the shared machine row; opened, it asks the cluster what the job uses. */
function JobDetails({ job, onChanged, onCancel }: { job: HpcJob; onChanged: () => Promise<void>; onCancel: () => void }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url!;
  const [detail, setDetail] = useState<HpcJobDetail | null>(null);
  const [mem, setMem] = useState('');
  const [hours, setHours] = useState('');
  const pending = job.state === 'PENDING';
  useEffect(() => {
    let stale = false;
    api.hpc<HpcJobDetail>(mcpUrl, 'POST', `jobs/${encodeURIComponent(job.key)}/detail`).then((next) => { if (!stale) setDetail(next); }, () => undefined);
    return () => { stale = true; };
  }, [api, mcpUrl, job.key, job.state]);
  const set = (body: object) => run(() => api.hpc(mcpUrl, 'POST', `jobs/${encodeURIComponent(job.key)}/set`, body), t.hpc.changed).then((next) => {
    if (next === undefined) return undefined;
    setMem('');
    setHours('');
    return onChanged();
  });
  const peak = detail?.used?.mem_gb ?? job.mem_used_gb;
  const times: [string, string | undefined][] = [[t.hpc.submittedAt, detail?.submitted_at ?? job.submitted_at ?? undefined], [t.hpc.expected, detail?.expected_start], [t.hpc.startedAt, detail?.started_at], [t.hpc.endsBy, detail?.ends_by]];
  return (
    <div className="thunder-instance-detail">
      <div className="thunder-detail-grid">
        <span>{t.hpc.jobId}<b className="mono">{job.key}</b></span>
        <span>{t.hpc.memory}<b>{peak !== null && peak !== undefined ? t.cloud.meterOf(`${peak} GB`, `${job.mem_gb ?? '-'} GB`) : `${job.mem_gb ?? '-'} GB`}</b></span>
        <span>{t.hpc.size}<b>{t.hpc.sizeOf(job.nodes, job.cpus, job.gpus)}</b></span>
        {job.run_id !== null && <span>{t.hpc.run}<b className="mono">{job.run_id}</b></span>}
        {detail?.run_dir !== undefined && <span>{t.hpc.folder}<b className="mono">{detail.run_dir}</b></span>}
        {detail?.node_list !== undefined && <span>{t.hpc.nodeList}<b className="mono">{detail.node_list}</b></span>}
        {detail?.qos !== undefined && <span>QOS<b className="mono">{detail.qos}</b></span>}
        {detail?.waiting_for !== undefined && <span>{t.hpc.waitsFor}<b>{detail.waiting_for}</b></span>}
        {times.map(([label, at]) => at !== undefined && <span key={label}>{label}<b>{formatTime(at, t.dateLocale)}</b></span>)}
        {detail?.ran_hours !== undefined && detail.ran_hours > 0 && <span>{t.hpc.ran}<b>{t.hpc.hoursShort(detail.ran_hours)}</b></span>}
        {detail?.cards?.map((card, index) => <span key={index}>{`GPU ${index}`}<b>{t.hpc.cardUse(card.percent ?? 0, card.used_gb, card.of_gb)}</b><CloudMeter value={card.percent ?? 0} max={100} tone="ink" /></span>)}
        {detail?.parts !== undefined && <span>{t.hpc.parts}<b>{t.hpc.partsOf(detail.parts.completed, detail.parts.failed, detail.parts.asked)}</b></span>}
      </div>
      {detail?.log_tail !== undefined && detail.log_tail.trim() !== '' && <div className="hpc-log"><span>{t.hpc.log}</span><pre className="hpc-text">{detail.log_tail}</pre></div>}
      <div className="thunder-actions">
        {pending && (
          <>
            <input type="number" min="1" className="hpc-short" placeholder={`${job.mem_gb ?? ''} GB`} aria-label={t.hpc.newMemory} title={t.hpc.newMemory} value={mem} onChange={(event) => setMem(event.target.value)} />
            <input type="number" min="0.1" step="0.5" className="hpc-short" placeholder={`${job.hours ?? ''} h`} aria-label={t.hpc.newHours} title={t.hpc.newHours} value={hours} onChange={(event) => setHours(event.target.value)} />
            <ActionButton className="btn btn-quiet btn-sm" disabled={mem === '' && hours === ''} onAction={() => set({ ...(mem === '' ? {} : { mem_gb: Number(mem) }), ...(hours === '' ? {} : { hours: Number(hours) }) })}>{t.hpc.apply}</ActionButton>
            <ActionButton className="btn btn-quiet btn-sm" onAction={() => set({ hold: !/Held/i.test(job.reason ?? '') })}>{/Held/i.test(job.reason ?? '') ? t.hpc.release : t.hpc.hold}</ActionButton>
          </>
        )}
        <button type="button" className="btn btn-destructive btn-sm" onClick={onCancel}>{t.hpc.cancel}</button>
      </div>
    </div>
  );
}

function JobRow({ job, label, onChanged }: { job: HpcJob; label: string | null; onChanged: () => Promise<void> }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [cancelling, setCancelling] = useState(false);
  const pending = job.state === 'PENDING';
  const started = pending ? null : job.starts_at;
  const ends = started !== null && job.hours !== null ? new Date(Date.parse(started) + job.hours * 3600_000).toISOString() : null;
  const now = useReadNow();
  const going = started !== null ? Math.max(0, (now - Date.parse(started)) / 3600_000) : 0;
  return (
    <CloudMachine
      tone={pending ? 'warn' : job.state === 'RUNNING' ? 'ok' : 'muted'}
      status={t.hpc.jobState[job.state] ?? job.state}
      name={job.name}
      hardware={job.queue}
      note={[t.hpc.sizeOf(job.nodes, job.cpus, job.gpus), pending && job.reason !== null && job.reason !== 'None' ? job.reason : null].filter((part) => part !== null).join(' · ')}
      cost={job.yuan_per_hour !== null ? `${yuan(job.yuan_per_hour)}${t.cloud.perHourUnit}` : t.hpc.noPrice}
      costNote={job.yuan_per_hour !== null && started !== null ? t.cloud.soFar(yuan(job.yuan_per_hour * going)) : undefined}
      time={<CloudTime start={started} end={ends} noEnd={pending ? (job.starts_at !== null ? t.hpc.startsAt(formatTime(job.starts_at, t.dateLocale)) : t.hpc.inQueue) : '-'} />}
      owner={job.window ?? job.by ?? t.hpc.byHand}
      ownerNote={label ?? undefined}
      moreLabel={t.thunder.details}
      after={cancelling && (
        <ConfirmDialog title={t.hpc.cancelTitle(job.name)} message={t.hpc.cancelMessage(job.key)} confirmLabel={t.hpc.cancel} onClose={() => setCancelling(false)} onConfirm={() => run(() => api.hpc(data.service.mcp_url!, 'POST', `jobs/${encodeURIComponent(job.key)}/cancel`), t.hpc.cancelled).then(onChanged)} />
      )}
    >
      <JobDetails job={job} onChanged={onChanged} onCancel={() => setCancelling(true)} />
    </CloudMachine>
  );
}

/** What is free in each queue, and what it costs. */
function QueueList({ platform }: { platform: HpcPlatform }) {
  const { t } = useI18n();
  return (
    <ul className="cloud-rows">
      {platform.queues.map((queue) => {
        const gpu = queue.gpus > 0;
        const [idle, total] = gpu ? [queue.idle_gpus, queue.total_gpus] : [queue.idle_cpus, queue.total_cpus];
        return (
          <li className="cloud-row hpc-row-queue" key={queue.queue}>
            <strong>{queue.queue}{queue.up === false ? <span className="tag">{t.hpc.closed}</span> : queue.test_only && <span className="tag">{t.hpc.testOnly}</span>}</strong>
            <span className="cloud-cell hpc-queue-facts">
              <span className="cloud-row-facts">{t.hpc.queueOf(queue.cores, queue.per_core_gb, gpu ? `${queue.gpus} × ${queue.gpu ?? 'GPU'}` : null, queue.max_hours)}</span>
              {queue.states !== null && <span className="cloud-cell-note">{[t.hpc.nodesOf(queue.states.idle ?? 0, queue.states.mixed ?? 0, queue.states.full ?? 0, queue.states.out ?? 0), queue.waiting ? t.hpc.jobsWaiting(queue.waiting) : null].filter((part) => part !== null).join(' · ')}</span>}
            </span>
            <span className="hpc-free">
              {idle !== null && total !== null ? <>{t.hpc.freeOf(idle, total, gpu)}<CloudMeter value={total - idle} max={total} tone="ink" /></> : <span className="cloud-quiet">-</span>}
            </span>
            <span className={queue.price === null ? 'hpc-cost cloud-quiet' : 'hpc-cost'} title={gpu ? t.hpc.priceGpu : t.hpc.priceCpu}>{queue.price === null ? t.hpc.noPrice : `¥${queue.price} ${gpu ? t.hpc.perGpuHour : t.hpc.perCoreHour}`}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** What of a queue is free, in the unit its jobs are counted in. */
function freeIn(platform: HpcPlatform, name: string | undefined) {
  const queue = platform.queues.find((one) => one.queue === name);
  if (queue === undefined) return null;
  const gpu = queue.gpus > 0;
  const [idle, total] = gpu ? [queue.idle_gpus, queue.total_gpus] : [queue.idle_cpus, queue.total_cpus];
  return idle === null || total === null ? null : { idle, total, gpu, waiting: queue.waiting ?? 0 };
}

// The code sources are served to a page on this computer only.
const HERE = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
const SIZES = ['cpus', 'gpus', 'mem_gb', 'hours'] as const;
const NO_SIZE = { queue: '', cpus: '', gpus: '', mem_gb: '', hours: '' };

/** A job from the console. What is left empty the queue or the preset decides; the preview is Slurm's own. */
function SubmitDialog({ state, platform, preset, onState, onDone, onClose }: BlockPropsOf & { /** The one to start from; '' for none. */ preset: string; onDone: () => Promise<void>; onClose: () => void }) {
  const { api, data, run, notify } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const mcpUrl = data.service.mcp_url!;
  const usable = platform.accounts.filter((one) => one.login.state === 'ok');
  const [place, setPlace] = useState((usable.find((one) => one.id === platform.used_by_default) ?? usable[0])?.place ?? '');
  const [asked, setAsked] = useState({ preset, name: '', command: '', results: '', scope: '', ...NO_SIZE });
  // The projects whose code AGORA checks out: those of the connected sources, on this computer only.
  const sources = useCached<{ sources: CodeSourceSummary[] }>(HERE ? `code:${mcpUrl}` : undefined, HERE ? () => api.codeSources(mcpUrl) : undefined).value?.sources ?? [];
  const scopes = [...new Set(sources.flatMap((one) => [...(one.required_scopes ?? []), ...one.scopes.map((entry) => entry.scope)]))];
  const [seen, setSeen] = useState<{ of: string; preview?: HpcSubmitted['preview']; problem?: string } | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [busy, track] = useBusy();
  const set = (part: Partial<typeof asked>) => setAsked((value) => ({ ...value, ...part }));
  const account = usable.find((one) => one.place === place);
  const toDrive = state.settings.relay_here || state.settings.upload_relay?.enabled === true || account?.drive_reach === 'direct' || account?.drive_reach === 'proxy';
  const shape = {
    place, ...(asked.preset !== '' ? { preset: asked.preset } : {}), ...(asked.queue !== '' ? { queue: asked.queue } : {}),
    ...Object.fromEntries(SIZES.filter((field) => asked[field].trim() !== '').map((field) => [field, Number(asked[field])])),
  };
  const key = JSON.stringify(shape);
  useEffect(() => {
    let stale = false;
    // After the last key only: each preview is a question to the platform.
    const timer = window.setTimeout(() => {
      api.hpc<HpcSubmitted>(mcpUrl, 'POST', 'submit', { ...JSON.parse(key), command: 'true' }).then(
        (next) => { if (!stale) setSeen({ of: key, preview: next.preview }); },
        (error: Error) => { if (!stale) setSeen({ of: key, problem: error.message }); },
      );
    }, 600);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [api, mcpUrl, key]);
  const now = seen?.of === key ? seen : null;
  const plan = now?.preview?.plan;
  const cost = now?.preview?.at_most;
  const at = now?.preview?.slurm_would_start_at;
  const refuses = now?.preview?.slurm_refuses;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const job = { ...shape, command: asked.command, ...(asked.name.trim() !== '' ? { name: asked.name.trim() } : {}), ...(toDrive && asked.results.trim() !== '' ? { results: asked.results.trim() } : {}), ...(asked.scope.trim() !== '' ? { scope: asked.scope.trim() } : {}), yes: true };
    void track(run(() => api.hpc<HpcSubmitted>(mcpUrl, 'POST', 'submit', job))).then((next) => {
      if (next === undefined) return undefined;
      notify('ok', t.hpc.submitted(next.job_id ?? ''));
      onClose();
      return onDone();
    });
  };
  const keep = () => {
    const name = naming?.trim() ?? '';
    if (plan === undefined || name === '') return undefined;
    const value = { queue: plan.queue, ...(plan.nodes > 1 ? { nodes: plan.nodes } : {}), cpus: plan.cpus, ...(plan.gpus > 0 ? { gpus: plan.gpus } : {}), mem_gb: plan.mem_gb, hours: plan.hours };
    return change(() => api.hpc(mcpUrl, 'POST', 'settings', { presets: { [platform.name]: { [name]: value } } }), t.hpc.presetSaved).then((next) => {
      if (next === undefined) return;
      setNaming(null);
      set({ preset: name, ...NO_SIZE });
    });
  };
  return (
    <Dialog title={t.hpc.submitTitle} onClose={onClose} wide>
      <form className="form" onSubmit={submit}>
        <div className="field-row">
          {usable.length > 1 && <label className="field"><span>{t.cloud.account}</span><select value={place} onChange={(event) => setPlace(event.target.value)}>{usable.map((one) => <option key={one.place} value={one.place}>{one.label}</option>)}</select></label>}
          <label className="field">
            <span>{t.hpc.preset}</span>
            <select value={asked.preset} onChange={(event) => set({ preset: event.target.value, ...NO_SIZE })}>
              {platform.presets.filter((one) => one.problem === undefined).map((one) => <option key={one.name} value={one.name}>{one.own ? one.name : t.hpc.presetName[one.name] ?? one.name}</option>)}
              <option value="">{t.hpc.custom}</option>
            </select>
          </label>
          <label className="field">
            <span>{t.hpc.queue}</span>
            <select value={asked.queue} onChange={(event) => set({ queue: event.target.value })}>
              <option value="">{plan !== undefined && asked.queue === '' ? `${plan.queue} (${t.hpc.automatic})` : t.hpc.automatic}</option>
              {platform.queues.filter((one) => one.up !== false).map((one) => <option key={one.queue} value={one.queue}>{one.queue}</option>)}
            </select>
          </label>
          <label className="field"><span>{t.hpc.jobName}</span><input value={asked.name} maxLength={60} placeholder={t.hpc.optional} onChange={(event) => set({ name: event.target.value })} /></label>
        </div>
        <label className="field"><span>{t.hpc.command}</span><textarea className="mono" rows={4} autoFocus spellCheck={false} value={asked.command} onChange={(event) => set({ command: event.target.value })} /><small>{t.hpc.commandHint}</small></label>
        <div className="field-row">
          {SIZES.map((field) => (
            <label className="field" key={field}><span>{t.hpc.sizeField[field]}</span><input type="number" min="0" step={field === 'hours' ? '0.1' : '1'} value={asked[field]} placeholder={plan !== undefined ? String(Number(plan[field].toFixed(2))) : ''} onChange={(event) => set({ [field]: event.target.value })} /></label>
          ))}
        </div>
        {sources.length > 0 && (
          <label className="field">
            <span>{t.hpc.codeField}</span>
            <input className="mono" list="hpc-scopes" spellCheck={false} maxLength={60} pattern="[A-Za-z0-9._\-]+" value={asked.scope} placeholder={t.hpc.optional} onChange={(event) => set({ scope: event.target.value })} />
            <datalist id="hpc-scopes">{scopes.map((one) => <option key={one} value={one} />)}</datalist>
            <small>{t.hpc.codeFieldHint}</small>
          </label>
        )}
        {toDrive && <label className="field"><span>{t.hpc.resultsField}</span><input className="mono" spellCheck={false} value={asked.results} placeholder={t.hpc.optional} onChange={(event) => set({ results: event.target.value })} /></label>}
        <div className="hpc-preview" aria-live="polite">
          {now === null ? <span className="cloud-quiet">{t.hpc.estimating}</span> : now.problem !== undefined ? <span className="hpc-problem">{now.problem}</span> : plan !== undefined && (
            <div className="thunder-detail-grid">
              <span>{t.hpc.willAsk}<b>{[plan.queue, t.hpc.sizeOf(plan.nodes, plan.cpus, plan.gpus), `${plan.mem_gb} GB`, t.hpc.hoursShort(plan.hours)].join(' · ')}</b></span>
              <span>{t.hpc.costAtMost}<b>{[cost?.core_hours !== undefined ? `${cost.core_hours} ${t.hpc.coreHours}` : null, cost?.gpu_hours !== undefined ? `${cost.gpu_hours} ${t.hpc.gpuHours}` : null, cost !== undefined && cost.yuan !== null ? yuan(cost.yuan) : null].filter((part) => part !== null).join(' · ')}</b></span>
              <span className={refuses !== undefined ? 'hpc-problem' : undefined}>{refuses !== undefined ? t.hpc.refuses : t.hpc.startWhen}<b>{refuses ?? (at === undefined ? t.hpc.startUnknown : Date.parse(at) - Date.now() < 90_000 ? t.hpc.startNow : t.hpc.startAbout(formatTime(at, t.dateLocale)))}</b></span>
              {now?.preview?.choices?.map((one) => <span key={`${one.target}/${one.queue}`}>{one.queue}<b>{t.hpc.startAbout(formatTime(one.starts_at, t.dateLocale))}</b></span>)}
            </div>
          )}
          {account?.assoc?.arrears === true && <p className="hpc-problem">{t.hpc.arrears}</p>}
        </div>
        <div className="form-actions">
          <span className="hpc-keep">
            {naming === null ? <button type="button" className="btn btn-quiet btn-sm" disabled={plan === undefined} onClick={() => setNaming('')}>{t.hpc.savePreset}</button> : (
              <>
                <input autoFocus maxLength={40} value={naming} placeholder={t.hpc.presetField} aria-label={t.hpc.presetField} onChange={(event) => setNaming(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void keep(); } }} />
                <ActionButton className="btn btn-sm" disabled={naming.trim() === '' || plan === undefined} onAction={keep}>{t.common.save}</ActionButton>
              </>
            )}
          </span>
          <button type="button" className="btn btn-quiet" onClick={onClose}>{t.common.cancel}</button>
          <SubmitButton busy={busy} disabled={asked.command.trim() === '' || plan === undefined}>{t.hpc.submit}</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

/** The ready-made sizes with what is free for each at the moment, and the way to hand a job in. */
function Presets({ platform, onState, onSubmit }: { platform: HpcPlatform; onState: (next: HpcState) => void; onSubmit: (preset: string) => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const ready = platform.accounts.some((one) => one.login.state === 'ok');
  const forget = (one: HpcPreset) => change(() => api.hpc(data.service.mcp_url!, 'POST', 'settings', { presets: { [platform.name]: { [one.name]: null } } }), t.hpc.presetRemoved);
  return (
    <>
      <ul className="cloud-rows">
        {platform.presets.map((one) => {
          const free = freeIn(platform, one.queue);
          const name = one.own ? one.name : t.hpc.presetName[one.name] ?? one.name;
          const facts = one.problem !== undefined ? t.hpc.presetBroken : t.hpc.presetOf(one.nodes ?? 1, one.cpus ?? 0, (one.gpus ?? 0) > 0 ? `${one.gpus} × ${one.gpu ?? 'GPU'}` : null, one.mem_gb ?? 0, t.hpc.hoursShort(one.hours ?? 0));
          return (
            <li className="cloud-row hpc-row-preset" key={one.name}>
              <strong title={name}>{name}{one.queue !== undefined && <span className="tag">{one.queue}</span>}</strong>
              <span className="cloud-row-facts" title={one.problem ?? facts}>{facts}</span>
              <span className="hpc-free">{free === null ? <span className="cloud-quiet">-</span> : <>{[t.hpc.freeOf(free.idle, free.total, free.gpu), free.waiting > 0 ? t.hpc.jobsWaiting(free.waiting) : null].filter((part) => part !== null).join(' · ')}<CloudMeter value={free.total - free.idle} max={free.total} tone="ink" /></>}</span>
              <span className="hpc-row-act">
                {one.own && <ActionButton className="btn btn-quiet btn-sm hpc-icon" title={t.hpc.removePreset(name)} onAction={() => forget(one)}><Icon name="close" size={13} /></ActionButton>}
                <button type="button" className="btn btn-sm" disabled={!ready || one.problem !== undefined} onClick={() => onSubmit(one.name)}>{t.hpc.submit}</button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="hpc-foot"><button type="button" className="cloud-fold-chip" disabled={!ready} onClick={() => onSubmit('')}><Icon name="plus" size={12} />{t.hpc.customJob}</button></div>
    </>
  );
}

/** One store of the platform: space and number of files against what is allowed. */
function Store({ label, quota }: { label: string; quota: HpcQuota | undefined }) {
  const { t } = useI18n();
  if (quota === undefined) return null;
  const count = (value: number) => value.toLocaleString(t.dateLocale);
  return (
    <span>
      {label}
      <b>{t.hpc.ofGb(size(quota.used_gb), quota.limit_gb === null ? null : size(quota.limit_gb))}</b>
      {quota.limit_gb !== null && <CloudMeter value={quota.used_gb} max={quota.limit_gb} />}
      {quota.files > 0 && <em className={quota.max_files !== null && quota.files > quota.max_files * 0.9 ? 'hpc-problem' : undefined}>{t.hpc.filesOf(count(quota.files), quota.max_files === null ? null : count(quota.max_files))}</em>}
    </span>
  );
}

function AccountRow({ state, platform, place, onState }: BlockPropsOf & { place: HpcPlace }) {
  const { api, data, run, openSettings } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const [open, setOpen] = useState(false);
  const mcpUrl = data.service.mcp_url!;
  const certificate = state.accounts.find((one) => one.id === place.id)?.certificate;
  const isDefault = platform.used_by_default === place.id;
  const openTab = (forData: boolean) => change(() => api.hpc(mcpUrl, 'POST', 'tabby/open', { place: place.place, data: forData }), t.hpc.tabOpened);
  const mount = () => run(() => api.hpc(mcpUrl, 'POST', 'mount', { cluster: place.place, action: place.mount !== null ? 'unmount' : 'mount' })).then(() => change(() => api.hpcState(mcpUrl)));
  const facts = [
    certificate?.valid_to !== undefined ? t.hpc.certUntil(formatTime(certificate.valid_to, t.dateLocale)) : null,
    place.quota?.group !== undefined ? `${t.hpc.groupStorage} ${size(place.quota.group.used_gb)}${place.quota.group.limit_gb === null ? '' : ` / ${size(place.quota.group.limit_gb)}`}` : place.storage_gb !== null ? t.hpc.stored(place.storage_gb) : null,
    t.hpc.monthOf(place.month.core_hours.toFixed(1), place.month.gpu_hours.toFixed(1)),
  ].filter((part) => part !== null).join(' · ');
  return (
    <li className={`hpc-account ${open ? 'is-open' : ''}`}>
      <div className="cloud-row hpc-row-account">
        <strong>{place.label}{isDefault && platform.accounts.length > 1 && <span className="tag">{t.hpc.isDefault}</span>}</strong>
        <Pill tone={LOGIN_TONE[place.login.state] ?? 'danger'}>{t.hpc.login[place.login.state] ?? place.login.state}</Pill>
        <span className="cloud-row-facts" title={facts}>{facts}</span>
        {/* The one next step while the login does not stand. */}
        <span className="hpc-row-act">
          {place.login.state === 'no_session' ? <ActionButton className="btn btn-sm" onAction={() => openTab(false)}>{t.hpc.openInTabby}</ActionButton>
            : UNDER_WAY.has(place.login.state) ? null
            : place.login.state !== 'ok' ? <ActionButton className="btn btn-sm" onAction={() => change(() => api.hpc(mcpUrl, 'POST', 'check', { place: place.place }))}>{t.hpc.check}</ActionButton>
            : <span className="hpc-amount">{place.balance !== null ? yuan(Math.max(0, place.balance.estimate_yuan)) : ''}</span>}
        </span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.thunder.details} />
      </div>
      {open && (
        <div className="thunder-instance-detail hpc-account-detail">
          {place.login.state !== 'ok' && t.hpc.loginHelp[place.login.state] !== undefined && <p className="cloud-fold-note">{t.hpc.loginHelp[place.login.state]}</p>}
          <div className="thunder-detail-grid">
            <span>{t.hpc.user}<b className="mono">{place.id}</b></span>
            <span>{t.hpc.via}<b>{place.via === 'password' ? t.hpc.viaPassword : place.via === 'tabby' ? t.hpc.viaTabby : t.hpc.viaCertificate}</b></span>
            {place.tabby !== null && <span>{t.hpc.dataLogin}<b>{place.tabby.data ? t.hpc.login.ok : t.hpc.login.no_session}</b></span>}
            <span>{t.hpc.driveReach}<b>{t.hpc.reach[place.drive_reach ?? 'unknown'] ?? place.drive_reach}</b></span>
            <span>{t.hpc.home}<b className="mono">{place.home ?? '-'}</b></span>
            <Store label={t.hpc.groupStorage} quota={place.quota?.group} />
            <Store label={t.hpc.ownStorage} quota={place.quota?.user} />
            <Store label={t.hpc.coldStorage} quota={place.quota?.cold} />
            {place.assoc !== null && (
              <>
                <span>{t.hpc.slurmAccount}<b className="mono">{place.assoc.account}</b></span>
                <span>{t.hpc.accountLimits}<b>{t.hpc.accountLimitsOf(place.assoc.max_jobs, place.assoc.max_gpus)}</b></span>
                {place.assoc.fair_share !== undefined && <span title={t.hpc.fairShareHint}>{t.hpc.fairShare}<b>{place.assoc.fair_share.toFixed(2)}</b></span>}
              </>
            )}
            <span>{t.hpc.connection}<b>{place.connected ? t.hpc.connectionOpen : t.hpc.connectionClosed}</b></span>
            {place.details_at !== null && <span>{t.hpc.detailsRead}<b>{formatTime(place.details_at, t.dateLocale)}</b></span>}
            <span>{t.hpc.lastRead}<b>{place.read_at !== null ? formatTime(place.read_at, t.dateLocale) : '-'}</b></span>
          </div>
          <div className="thunder-actions hpc-actions">
            {place.tabby !== null && !place.tabby.data && place.login.state === 'ok' && <ActionButton className="btn btn-quiet btn-sm" title={t.hpc.dataLoginHint} onAction={() => openTab(true)}>{t.hpc.openData}</ActionButton>}
            {place.via !== 'tabby' && (state.winfsp || place.mount !== null) && <ActionButton className="btn btn-quiet btn-sm" title={t.hpc.mountHint} onAction={mount}>{place.mount !== null ? t.hpc.unmountHere(place.mount.at) : t.hpc.mountHere}</ActionButton>}
            {place.login.state === 'ok' && <ActionButton className="btn btn-quiet btn-sm" onAction={() => change(() => api.hpc(mcpUrl, 'POST', 'check', { place: place.place }))}>{t.hpc.check}</ActionButton>}
            <button type="button" className="btn btn-quiet btn-sm hpc-actions-end" onClick={() => openSettings('hpc')}>{t.hpc.inSettings}</button>
          </div>
        </div>
      )}
    </li>
  );
}

type BlockPropsOf = Omit<BlockProps, 'onRefresh'>;

/** The accounts of the platform and how their logins stand. They are set up in the settings. */
function Accounts({ state, platform, onState }: BlockPropsOf) {
  const { openSettings } = useConsole();
  const { t } = useI18n();
  return (
    <>
      <ul className="cloud-rows hpc-accounts">
        {platform.accounts.map((place) => <AccountRow key={place.place} state={state} platform={platform} place={place} onState={onState} />)}
      </ul>
      <div className="hpc-foot"><button type="button" className="cloud-fold-chip hpc-go" onClick={() => openSettings('hpc')}>{t.hpc.manageAccounts}<Icon name="down" size={12} /></button></div>
    </>
  );
}

const parentOf = (path: string) => path.replace(/\/[^/]+\/?$/, '') || '/';

/** The account's folders on the cluster. Drive copies start from here and run over there. */
function Files({ platform, onRefresh }: { platform: HpcPlatform; onRefresh: () => Promise<void> }) {
  const { api, data, run, notify } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url!;
  const usable = platform.accounts.filter((one) => one.login.state === 'ok');
  const [chosen, setChosen] = useState<string | null>(null);
  const place = (usable.find((one) => one.place === chosen) ?? usable.find((one) => one.id === platform.used_by_default) ?? usable[0])?.place;
  const [seen, setSeen] = useState<HpcFiles | null>(null);
  const [reading, setReading] = useState(false);
  const [text, setText] = useState<{ name: string; text: string; part: string } | null>(null);
  const [asking, setAsking] = useState<{ what: 'mkdir' | 'move' | 'to_drive' | 'from_drive'; path: string; value: string } | null>(null);
  const [deleting, setDeleting] = useState<{ path: string; size?: string } | null>(null);
  // The row whose tools are out, by its path.
  const [tools, setTools] = useState<string | null>(null);
  const files = useCallback(<T,>(body: object) => api.hpc<T>(mcpUrl, 'POST', 'files', { cluster: place, ...body }), [api, mcpUrl, place]);
  // The folder that is shown, for what ends later.
  const at = useRef('');
  const list = useCallback((path?: string) => {
    setReading(true);
    return run(() => files<HpcFiles>({ action: 'list', path })).then((next) => { if (next !== undefined) { at.current = `${place}:${next.path}`; setSeen(next); } }).finally(() => setReading(false));
  }, [files, place, run]);
  useEffect(() => {
    if (place !== undefined) void list();
    // Another account: its home folder. `run` is new on every render and no reason to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place]);
  if (place === undefined) return <p className="cloud-fold-empty">{t.hpc.loginFirst}</p>;
  if (seen === null) return <p className="cloud-fold-empty">{t.cloud.reading}</p>;
  const inside = `${seen.path}/`.startsWith(`${seen.home}/`);
  const read = (name: string) => void run(() => files<{ text: string; part: string }>({ action: 'read', path: `${seen.path}/${name}` })).then((next) => { if (next !== undefined) setText({ name, ...next }); });
  const askDelete = (path: string) => {
    setDeleting({ path });
    void files<{ size_gb: number; files: number }>({ action: 'size', path }).then((size) => setDeleting((now) => (now?.path === path ? { path, size: t.hpc.sizeIs(size.size_gb, size.files) } : now)), () => undefined);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (asking === null) return Promise.resolve();
    const value = asking.value.trim();
    const work = asking.what === 'mkdir' ? () => files({ action: 'mkdir', path: `${asking.path}/${value}`, yes: true })
      : asking.what === 'move' ? () => files({ action: 'move', path: asking.path, to: value.startsWith('/') ? value : `${parentOf(asking.path)}/${value}`, yes: true })
      : () => api.hpc(mcpUrl, 'POST', 'drive', { cluster: place, action: 'copy', direction: asking.what, path: asking.path, drive: value, yes: true });
    return run(work, asking.what === 'to_drive' || asking.what === 'from_drive' ? t.hpc.copyStarted : undefined).then((next) => {
      if (next === undefined) return undefined;
      setAsking(null);
      return asking.what === 'to_drive' || asking.what === 'from_drive' ? onRefresh() : list(seen.path);
    });
  };
  const trail = seen.path === seen.home ? [] : inside ? seen.path.slice(seen.home.length + 1).split('/') : seen.path.split('/').filter(Boolean);
  return (
    <div className="hpc-files">
      <div className="hpc-path">
        {usable.length > 1 && <select value={place} aria-label={t.cloud.account} onChange={(event) => setChosen(event.target.value)}>{usable.map((one) => <option key={one.place} value={one.place}>{one.label}</option>)}</select>}
        <button type="button" className="btn btn-quiet btn-sm" onClick={() => void list()}>{inside || seen.path === seen.home ? '~' : '/'}</button>
        {trail.map((part, index) => {
          const path = `${inside ? seen.home : ''}/${trail.slice(0, index + 1).join('/')}`;
          return <button key={path} type="button" className="btn btn-quiet btn-sm" onClick={() => void list(path)}>/ {part}</button>;
        })}
        {reading && <span className="cloud-quiet">{t.cloud.reading}</span>}
        <span className="hpc-path-tools">
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => setAsking({ what: 'mkdir', path: seen.path, value: '' })}><Icon name="plus" size={12} />{t.hpc.newFolder}</button>
          {seen.path !== seen.home && inside && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setAsking({ what: 'from_drive', path: seen.path, value: '' })}>{t.hpc.fromDrive}</button>}
        </span>
      </div>
      {seen.items.length === 0 ? <p className="cloud-fold-empty">{t.hpc.emptyFolder}</p> : (
        <ul className="cloud-rows hpc-file-list">
          {seen.items.map((item) => {
            const path = `${seen.path}/${item.name}`;
            // AGORA's own folder stays where it is; the server refuses it as well.
            const mine = (inside || seen.path === seen.home) && path !== `${seen.home}/agora` && path !== `${seen.home}/.ssh`;
            const open = tools === path;
            return (
              <li className={`cloud-row hpc-row-file ${open ? 'is-open' : ''}`} key={item.name}>
                <button type="button" className="hpc-file" title={item.name} onClick={() => (item.kind === 'file' ? read(item.name) : void list(path))}><Icon name={item.kind === 'dir' ? 'folder' : 'file'} size={15} /><span>{item.name}</span></button>
                {open ? (
                  <span className="hpc-file-tools">
                    {item.kind === 'dir' && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setAsking({ what: 'to_drive', path, value: item.name })}>{t.hpc.toDrive}</button>}
                    {mine && (
                      <>
                        <button type="button" className="btn btn-quiet btn-sm" onClick={() => setAsking({ what: 'move', path, value: item.name })}>{t.hpc.rename}</button>
                        <button type="button" className="btn btn-quiet btn-sm cloud-row-danger" onClick={() => askDelete(path)}>{t.hpc.delete}</button>
                      </>
                    )}
                  </span>
                ) : (
                  <>
                    <span className="cloud-row-time">{item.bytes !== undefined ? formatBytes(item.bytes) : ''}</span>
                    <span className="cloud-row-time">{formatTime(item.changed_at, t.dateLocale)}</span>
                  </>
                )}
                {item.kind === 'dir' || mine ? <MoreButton open={open} onToggle={() => setTools(open ? null : path)} label={t.hpc.fileTools(item.name)} /> : <span />}
              </li>
            );
          })}
          {seen.total > seen.items.length && <li className="cloud-machines-more">{t.hpc.moreFiles(seen.total - seen.items.length)}</li>}
        </ul>
      )}
      {text !== null && <Dialog wide title={text.name} onClose={() => setText(null)}><pre className="hpc-text">{text.text}</pre>{text.part === 'end' && <p className="muted small">{t.hpc.endOnly}</p>}</Dialog>}
      {asking !== null && (
        <Dialog title={t.hpc.ask[asking.what]} onClose={() => setAsking(null)}>
          <form className="form" onSubmit={(event) => void submit(event)}>
            <p className="hpc-ask-path mono" title={asking.path}>{asking.path}</p>
            <label className="field"><span>{t.hpc.askField[asking.what]}</span><input className="mono" autoFocus spellCheck={false} value={asking.value} onChange={(event) => setAsking({ ...asking, value: event.target.value })} />
              {(asking.what === 'to_drive' || asking.what === 'from_drive') && <small>{t.hpc.driveDirect}</small>}</label>
            <div className="form-actions">
              <button type="button" className="btn btn-quiet" onClick={() => setAsking(null)}>{t.common.cancel}</button>
              <button type="submit" className="btn btn-primary" disabled={asking.value.trim() === ''}>{t.hpc.askDo[asking.what]}</button>
            </div>
          </form>
        </Dialog>
      )}
      {deleting !== null && <ConfirmDialog title={t.hpc.deleteTitle} message={`${deleting.path}${deleting.size !== undefined ? ` (${deleting.size})` : ''}\n${t.hpc.deleteMessage}`} confirmLabel={t.hpc.delete} onClose={() => setDeleting(null)} onConfirm={() => {
        // The dialog closes at once; the list is read again when it is over, if it is still the one that is shown.
        const { path } = deleting;
        const above = parentOf(path);
        notify('ok', t.hpc.deleteBegun(path));
        void run(() => files({ action: 'delete', path, yes: true }).catch((error: unknown) => { throw notRemoved(error, t); }), t.hpc.deleteDone(path)).then(() => { if (at.current === `${place}:${above}`) void list(above); });
      }} />}
    </div>
  );
}

function DriveFold({ platform, onRefresh }: { platform: HpcPlatform; onRefresh: () => Promise<void> }) {
  const usable = platform.accounts.filter((one) => one.login.state === 'ok');
  const place = usable.find((one) => one.id === platform.used_by_default) ?? usable[0];
  return <>{platform.copies.length > 0 && <CopyList copies={platform.copies} onRefresh={onRefresh} />}{place !== undefined && <NodeMounts place={place} onRefresh={onRefresh} />}</>;
}

function CopyList({ copies, onRefresh }: { copies: HpcCopy[]; onRefresh: () => Promise<void> }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  return (
    <ul className="cloud-rows">
      {copies.map((copy) => (
        <li className="cloud-row cloud-row-job" key={copy.id} title={copy.error}>
          <strong>{copy.direction === 'to_drive' ? `→ ${copy.drive}` : `← ${copy.drive}`}</strong>
          <span className="cloud-row-facts">{[copy.there, copy.through !== undefined ? t.hpc.copyThrough(copy.through) : undefined, copy.progress, copy.by].filter(Boolean).join(' · ')}</span>
          <Pill tone={copy.state === 'done' ? 'ok' : copy.state === 'failed' ? 'danger' : 'muted'}>{t.hpc.copyState[copy.state] ?? copy.state}</Pill>
          {copy.state === 'running' ? <ActionButton className="btn btn-quiet btn-sm" onAction={() => run(() => api.hpc(data.service.mcp_url!, 'POST', 'drive', { cluster: copy.cluster, action: 'stop', id: copy.id })).then(onRefresh)}>{t.hpc.stop}</ActionButton> : <span />}
        </li>
      ))}
    </ul>
  );
}

/** Folders of Drive mounted on the data node of the account in use. */
function NodeMounts({ place, onRefresh }: { place: HpcPlace; onRefresh: () => Promise<void> }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [asked, setAsked] = useState<{ drive: string; at: string; read_only: boolean } | null>(null);
  const [busy, track] = useBusy();
  const call = (action: 'mount' | 'unmount', body: object, said: string) => run(() => api.hpc<object>(data.service.mcp_url!, 'POST', 'drive', { cluster: place.place, action, ...body, yes: true }), said);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (asked === null) return;
    void track(call('mount', { drive: asked.drive.trim(), at: asked.at.trim(), read_only: asked.read_only }, t.hpc.mounted)).then((next) => {
      if (next === undefined) return undefined;
      setAsked(null);
      return onRefresh();
    });
  };
  return (
    <>
      {place.node_mounts.map((one) => (
        <div className="cloud-row hpc-row-relay" key={one.at}>
          <strong>{`MyDrive/${one.drive}`}{one.read_only && <span className="tag">{t.hpc.mountReadOnly}</span>}</strong>
          <span className="cloud-row-facts mono" title={one.at}>{one.at}</span>
          <ActionButton className="btn btn-quiet btn-sm" onAction={() => call('unmount', { at: one.at }, t.hpc.unmounted).then(onRefresh)}>{t.hpc.unmount}</ActionButton>
        </div>
      ))}
      <div className="hpc-foot"><button type="button" className="cloud-fold-chip" onClick={() => setAsked({ drive: '', at: 'drive', read_only: place.drive_check?.uploads === 'text' })}><Icon name="plus" size={12} />{t.hpc.mountAdd}</button></div>
      {asked !== null && (
        <Dialog title={t.hpc.mountAdd} onClose={() => setAsked(null)}>
          <form className="form" onSubmit={submit}>
            <label className="field"><span>{t.hpc.mountDrive}</span><input className="mono" autoFocus spellCheck={false} value={asked.drive} onChange={(event) => setAsked({ ...asked, drive: event.target.value })} /><small>{t.hpc.mountDriveHint}</small></label>
            <label className="field"><span>{t.hpc.mountAt}</span><input className="mono" spellCheck={false} value={asked.at} onChange={(event) => setAsked({ ...asked, at: event.target.value })} /><small>{t.hpc.mountAtHint}</small></label>
            <div className="hpc-checks">
              <label>
                <span className="check">
                  <input type="checkbox" checked={asked.read_only} onChange={(event) => setAsked({ ...asked, read_only: event.target.checked })} />
                  <span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
                </span>
                {t.hpc.mountReadOnly}
              </label>
            </div>
            {place.drive_check?.uploads === 'text' && !asked.read_only && <p className="muted small">{t.hpc.mountTextOnly}</p>}
            <p className="muted small">{t.hpc.mountKept}</p>
            <div className="form-actions">
              <button type="button" className="btn btn-quiet" onClick={() => setAsked(null)}>{t.common.cancel}</button>
              <SubmitButton busy={busy} disabled={asked.at.trim() === ''}>{t.hpc.mountDo}</SubmitButton>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

/** One cluster as a provider. `state` null: not read yet, or not readable. */
export function HpcBlock({ state, name, failed, onState, onRefresh }: { state: HpcState | null; name: 'pi' | 'siyuan'; failed: boolean; onState: (next: HpcState) => void; onRefresh: () => Promise<void> }) {
  const { data, openSettings } = useConsole();
  const { t } = useI18n();
  // The job dialog: the preset it starts from, '' for none, null closed.
  const [submitting, setSubmitting] = useState<string | null>(null);
  const platform = state?.platforms.find((one) => one.name === name);
  const underWay = platform?.accounts.some((one) => UNDER_WAY.has(one.login.state) || one.reading) === true || state?.portal.state === 'signing_in' || state?.portal.reading === true;
  useEffect(() => {
    if (!underWay) return undefined;
    const timer = window.setInterval(() => void onRefresh().catch(() => undefined), 3000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [underWay]);
  if (state === null || platform === undefined) {
    return (
      <CloudProvider name={t.hpc.names[name]}>
        <p className="cloud-empty">{data.service.mcp_url === undefined || failed ? t.hpc.failed : t.cloud.reading}</p>
      </CloudProvider>
    );
  }
  // Switched off in the settings: nothing to watch.
  if (!platform.enabled) return null;
  const refresh = () => onRefresh().catch(() => undefined);
  const { accounts } = platform;
  const ok = accounts.filter((one) => one.login.state === 'ok');
  const worst = accounts.find((one) => HELD.has(one.login.state)) ?? accounts.find((one) => one.login.state !== 'ok');
  const ready = ok.length > 0;
  const pill = accounts.length === 0 ? { tone: 'muted', text: t.hpc.noAccount }
    : worst === undefined ? { tone: 'ok', text: t.hpc.login.ok }
    : ready ? { tone: 'warn', text: t.hpc.someLoggedIn(ok.length, accounts.length) }
    : { tone: LOGIN_TONE[worst.login.state] ?? 'danger', text: t.hpc.login[worst.login.state] ?? worst.login.state };
  const folds: CloudFold[] = [
    ...(accounts.length > 0 ? [{ id: 'accounts', label: t.hpc.accounts, count: accounts.length, tone: worst !== undefined ? 'warn' as const : undefined, content: <Accounts state={state} platform={platform} onState={onState} /> }] : []),
    ...(accounts.length > 0 ? [{ id: 'presets', label: t.hpc.presets, count: platform.presets.length, content: <Presets platform={platform} onState={onState} onSubmit={setSubmitting} /> }] : []),
    { id: 'queues', label: t.hpc.queues, count: platform.queues.length, tone: platform.usage.month.unpriced.length > 0 ? 'warn' : undefined, content: <QueueList platform={platform} /> },
    ...(ready ? [{ id: 'files', label: t.hpc.files, content: <Files platform={platform} onRefresh={refresh} /> }] : []),
    ...(platform.copies.length > 0 || ready ? [{ id: 'copies', label: 'Google Drive', count: platform.copies.length + accounts.reduce((sum, one) => sum + one.node_mounts.length, 0) || undefined, tone: platform.copies.some((one) => one.state === 'failed') ? 'warn' as const : undefined, content: <DriveFold platform={platform} onRefresh={refresh} /> }] : []),
    ...(state.recent.length > 0 ? [{
      id: 'activity', label: t.thunder.activityTitle, count: state.recent.length, tone: state.recent.some((entry) => !entry.ok) ? 'warn' as const : undefined,
      content: (
        <ul className="cloud-rows">
          {[...state.recent].reverse().map((entry, index) => (
            <li className="cloud-row cloud-row-log" key={`${entry.at}-${index}`}>
              <span className="cloud-row-time">{formatTime(entry.at, t.dateLocale)}</span>
              <span className="mono">{entry.what}</span>
              <span className="cloud-row-facts">{entry.by}</span>
              {entry.ok ? <span /> : <Pill tone="danger">{entry.code ?? t.thunder.activityFailed}</Pill>}
            </li>
          ))}
        </ul>
      ),
    }] : []),
  ];
  return (
    <CloudProvider
      name={t.hpc.names[name]}
      pill={<Pill tone={pill.tone}>{pill.text}</Pill>}
      tools={
        <>
          {accounts.length > 0 && <ReadAgain platform={platform} onState={onState} />}
          <button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={t.hpc.settingsOf} title={t.hpc.settingsOf} onClick={() => openSettings('hpc')}><Icon name="sliders" size={15} /></button>
        </>
      }
    >
      {accounts.length > 0 && <Tiles state={state} platform={platform} />}
      {accounts.some((one) => one.assoc?.arrears) && <p className="cloud-hint hpc-problem">{t.hpc.arrears}</p>}
      {accounts.length === 0 ? (
        <div className="cloud-empty hpc-begin">
          <span>{t.hpc.begin}</span>
          <button type="button" className="btn btn-sm" onClick={() => openSettings('hpc')}>{t.hpc.addAccount}</button>
        </div>
      ) : platform.jobs.length === 0 ? <p className="cloud-empty">{t.hpc.noJobs}</p> : (
        <CloudMachineList first={t.hpc.jobId}>
          {platform.jobs.map((job) => <JobRow key={job.key} job={job} label={accounts.length > 1 ? accounts.find((one) => one.place === job.cluster)?.label ?? null : null} onChanged={refresh} />)}
        </CloudMachineList>
      )}
      <CloudFolds folds={folds} initial={accounts.length > 0 && !ready && name === 'pi' ? 'accounts' : null} />
      {submitting !== null && <SubmitDialog state={state} platform={platform} preset={submitting} onState={onState} onDone={refresh} onClose={() => setSubmitting(null)} />}
    </CloudProvider>
  );
}
