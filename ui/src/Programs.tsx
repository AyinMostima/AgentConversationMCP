// Programs in the background: how busy the computer is, and only those programs that need a look:
// the ones that take much for minutes, the ones left behind by a conversation that is over, and
// the ones that did nothing for hours. They can be closed, given a lower priority, or left alone;
// the rest is folded away. Read anew only while the card is in sight.
import { useEffect, useRef, useState } from 'react';
import type { ProgramGroup, ProgramLimits, ProgramOther, Programs } from './api';
import { ConfirmDialog, useConsole } from './App';
import { CloudMeter, CloudSpark } from './CloudParts';
import { ActionButton, Icon, MoreButton, Pill, ProviderMark, Segmented, clientDisplayName, formatTime } from './format';
import { useI18n } from './i18n';
import { Check, Fold, Progress, Slider, bytesText, tail, useFolded } from './PlacesKit';

const PROVIDER: Record<string, string> = { claude: 'anthropic', codex: 'openai', antigravity: 'google', 'grok-build': 'xai-build' };
const TONE: Record<string, string> = { heavy: 'danger', left: 'warn', idle: 'muted', works: 'ok', helper: 'muted' };
const NEEDS = ['heavy', 'left', 'idle'];
const MINUTE_STEPS = [1, 2, 5, 10, 15, 30, 60];
const IDLE_STEPS = [30, 60, 120, 180, 240, 480, 720, 1440];
const percents = Array.from({ length: 19 }, (_, index) => 10 + index * 5);
const FULL_STEPS = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 99];
const FREE_STEPS = [2, 4, 6, 8, 12, 16, 24, 32];
const FULL = { full_cpu: 85, full_free_gb: 8, cap_cpu: 85 };
const CAP_STEPS = [25, 35, 50, 60, 70, 75, 80, 85, 90, 95, 100];

/** One figure of the computer: how much is taken now, over a slim bar, with how it went beside it. */
function Gauge({ name, value, note, points, trend }: { name: string; value: number | null; note: string; points: [number, number][]; trend: string }) {
  return (
    <div className="prog-gauge">
      <span className="prog-gauge-top"><span>{name}</span><CloudSpark points={points} label={trend} width={72} height={20} /></span>
      <strong>{value === null ? '—' : `${Math.round(value)}%`}</strong>
      <CloudMeter value={value ?? 0} max={100} />
      <small>{note}</small>
    </div>
  );
}

/** One program that needs a look: what it is, whose, what it takes; where it runs behind "...". */
function ProgramLine({ one, picked, onPick, result }: { one: ProgramGroup; picked?: boolean; onPick?: (on: boolean) => void; result?: string }) {
  const { t } = useI18n();
  const s = t.programs;
  const [open, setOpen] = useState(false);
  const name = one.does ?? one.name;
  const ran = one.since === null ? null : Math.max(0, Math.round((Date.now() - Date.parse(one.since)) / 1000));
  const byGpu = one.why === 'gpu' || (one.gpu > one.cpu && one.gpu > 0);
  const label = one.state === 'heavy' || (one.state === 'helper' && one.why !== undefined) ? s.whys[one.why ?? ''] ?? s.states.heavy : s.states[one.state] ?? one.state;
  // Why something left behind is not closed by itself, in a few words.
  const stays = one.state === 'left' && one.why !== undefined ? s.leftWhys[one.why] ?? null : null;
  return (
    <li className={`place-row ${open ? 'is-open' : ''}`}>
      <div className={`place-line prog-line ${onPick !== undefined ? 'has-check' : ''}`}>
        {onPick !== undefined && <Check checked={picked === true} label={s.pick(name)} onChange={onPick} />}
        {one.app !== null && PROVIDER[one.app] !== undefined ? <ProviderMark provider={PROVIDER[one.app]} size="sm" /> : <span className="old-icon"><Icon name="terminal" size={15} /></span>}
        <span className="place-name">
          <b title={one.cwd ?? undefined}>{name}</b>
          <small>{[one.owner ?? (one.app === null ? null : clientDisplayName(one.app)), stays, one.state === 'helper' ? s.states.helper : null, one.state === 'heavy' || ran === null ? null : one.still_minutes > 0 ? s.still(t.running.duration(one.still_minutes * 60)) : null, ran === null ? null : s.since(t.running.duration(ran)), one.low ? s.low : null, one.spared ? s.spared : null].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="prog-state">{result !== undefined ? <span className="place-doing">{result}</span> : <Pill tone={one.spared ? 'muted' : one.state === 'helper' ? 'warn' : TONE[one.state] ?? 'muted'}>{label}</Pill>}</span>
        <span className="place-size">{byGpu ? s.gpuUse(Math.round(one.gpu)) : s.cpuUse(Math.round(one.cpu))}<small>{bytesText(byGpu && one.gpu_memory > 0 ? one.gpu_memory : one.memory)}</small></span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={s.moreOf(name)} />
      </div>
      <Fold open={open}>
        <div className="prog-more">
          <div className="look-facts">
            <span>{s.where}<b className="mono" title={one.cwd ?? undefined}>{one.cwd === null ? '—' : tail(one.cwd)}</b><small>{[s.members(one.members), one.listens.length > 0 ? s.ports(one.listens.join(', ')) : null].filter(Boolean).join(' · ')}</small></span>
            <span>{s.meanUse}<b>{s.takes(Math.round(one.mean.cpu), one.mean.gpu > 0 ? Math.round(one.mean.gpu) : null, bytesText(one.memory))}</b>{one.gpu_memory > 0 && <small>{s.gpuMemory(bytesText(one.gpu_memory))}</small>}</span>
            <span className="prog-trend">{byGpu ? s.gpu : s.cpu}<CloudSpark points={one.points.map((point, index): [number, number] => [index, point[byGpu ? 1 : 0]])} label={s.trend(name)} width={132} height={28} /></span>
          </div>
          {one.why === 'steady' ? <p className="prog-hint">{s.steadyHint(Math.floor(one.steady_hours ?? 0), (one.steady_moved ?? 0) > 1024 ** 3 ? bytesText(one.steady_moved ?? 0) : null)}</p> : one.state === 'heavy' && <p className="prog-hint"><Icon name="cloud" size={14} />{s.cloudHint}</p>}
          {one.state === 'helper' && <p className="prog-hint">{s.helperHint}</p>}
          {one.state === 'left' && one.sure === false && <p className="prog-hint">{s.notSure}</p>}
        </div>
      </Fold>
    </li>
  );
}

/** What AGORA takes itself, in one quiet line; its own heavy work that runs or waits opens below it. */
function Own({ view }: { view: Programs }) {
  const { t } = useI18n();
  const s = t.programs;
  const [open, setOpen] = useState(false);
  const own = view.own ?? null;
  const pace = view.pace ?? null;
  if (own === null && pace === null) return null;
  const cpu = own === null ? pace!.own.cpu : own.service.cpu + own.bridges.cpu;
  const memory = own === null ? pace!.own.memory : own.service.memory + own.bridges.memory;
  const running = pace?.running ?? [];
  const waiting = pace?.waiting ?? [];
  const held = waiting.filter((one) => one.for === 'computer').length;
  const name = (one: { name: string }) => s.paceNames[one.name] ?? one.name;
  const time = (at: string | undefined) => (at === undefined ? null : formatTime(at, t.dateLocale));
  const said = [s.ownLine(cpu.toFixed(1), bytesText(memory)), running.length === 1 ? s.paceRuns(name(running[0])) : running.length > 1 ? s.paceRunN(running.length) : null, held > 0 ? s.paceHeld(held) : waiting.length > 0 ? s.paceQueued(waiting.length) : null].filter(Boolean).join(' · ');
  const parts = own === null ? null : [s.ownService(own.service.processes, own.service.cpu.toFixed(1), bytesText(own.service.memory)), s.ownBridges(own.bridges.processes, own.bridges.cpu.toFixed(1), bytesText(own.bridges.memory))].join(' · ');
  if (running.length + waiting.length === 0) return <p className="prog-own" title={parts ?? undefined}>{said}</p>;
  return (
    <div className={`prog-own-box ${open ? 'is-open' : ''}`}>
      <button type="button" className="following-head prog-own" aria-expanded={open} onClick={() => setOpen((value) => !value)}><b>{said}</b><Icon name="down" size={14} /></button>
      <Fold open={open}>
        <div className="prog-own-more">
          <ul className="look-list">
            {running.map((one) => <li key={`r${one.name}${one.since}`}><b>{name(one)}</b><span>{s.paceRunning}</span><time>{s.paceSince(time(one.since) ?? '')}</time></li>)}
            {waiting.map((one) => <li key={`w${one.name}${one.since}`}><b>{name(one)}</b><span>{[one.for === 'computer' ? s.paceForComputer : s.paceForTurn, one.latest === undefined ? null : s.paceLatest(time(one.latest) ?? '')].filter(Boolean).join(' · ')}</span><time>{s.paceSince(time(one.since) ?? '')}</time></li>)}
          </ul>
          <small>{[pace !== null && (pace.level === 'full' || pace.level === 'limit') ? s.paceFull(pace.why === 'memory' ? s.memory : s.cpu) : null, parts].filter(Boolean).join(' · ')}</small>
        </div>
      </Fold>
    </div>
  );
}

/** From when a program counts as too heavy or as left over, and what then happens by itself. */
function Limits({ view, mcpUrl, onSaved }: { view: Programs; mcpUrl: string; onSaved: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const s = t.programs;
  const [limits, setLimits] = useState<ProgramLimits>(view.limits);
  const kept = JSON.stringify(view.limits);
  // What was said last, whatever the page has read meanwhile: a second move right after the first counts as well.
  const said = useRef<ProgramLimits>(view.limits);
  const saving = useRef(0);
  useEffect(() => { if (saving.current > 0) return; said.current = JSON.parse(kept) as ProgramLimits; setLimits(said.current); }, [kept]);
  const save = async (part: Partial<ProgramLimits>) => {
    const before = said.current;
    said.current = { ...before, ...part };
    setLimits((old) => ({ ...old, ...part }));
    saving.current += 1;
    const answer = await run(() => api.placesPolicy(mcpUrl, { programs: part }), t.places.saved);
    saving.current -= 1;
    if (answer === undefined) { for (const name of Object.keys(part) as (keyof ProgramLimits)[]) if (said.current[name] === part[name]) said.current = { ...said.current, [name]: before[name] }; if (saving.current === 0) setLimits(said.current); return; }
    if (saving.current === 0) onSaved();
  };
  const slide = (label: string, name: 'cpu' | 'gpu' | 'minutes' | 'idle_minutes' | 'full_cpu' | 'full_free_gb' | 'cap_cpu', steps: number[], text: (value: number) => string) => {
    const value = limits[name] ?? FULL[name as keyof typeof FULL];
    return (
      <div className="set-figure has-slider">
        <span>{label}</span>
        <Slider label={label} steps={steps} value={value} text={text(value)} onChange={(next) => setLimits((old) => ({ ...old, [name]: next }))} onCommit={(next) => { if (next !== said.current[name]) void save({ [name]: next }); }} />
        <output className="set-value">{text(value)}</output>
      </div>
    );
  };
  return (
    <div className="prog-limits">
      <div className="set-figures">
        {slide(s.cpuOver, 'cpu', percents, (value) => `${value}%`)}
        {slide(s.gpuOver, 'gpu', percents, (value) => `${value}%`)}
        {slide(s.forMinutes, 'minutes', MINUTE_STEPS, (value) => s.minutes(value))}
        {slide(s.idleOver, 'idle_minutes', IDLE_STEPS, (value) => (value % 60 === 0 ? s.hours(value / 60) : s.minutes(value)))}
        {slide(s.fullCpu, 'full_cpu', FULL_STEPS, (value) => `${value}%`)}
        {slide(s.fullFree, 'full_free_gb', FREE_STEPS, (value) => `${value} GB`)}
        {limits.heavy === 'ease' && slide(s.capCpu, 'cap_cpu', CAP_STEPS, (value) => `${value}%`)}
      </div>
      <div className="prog-auto">
        <div className="old-rule"><span>{s.whenHeavy}</span><Segmented size="sm" label={s.whenHeavy} value={limits.heavy} onChange={(heavy) => void save({ heavy })} options={[{ id: 'off', label: s.heavyModes.off }, { id: 'tell', label: s.heavyModes.tell }, { id: 'ease', label: s.heavyModes.ease }]} /></div>
        <div className="old-rule"><span>{s.whenIdle}<small>{limits.idle === 'close' ? s.idleClose : s.idleNote}</small></span><Segmented size="sm" label={s.whenIdle} value={limits.idle} onChange={(idle) => void save({ idle })} options={[{ id: 'off', label: s.idleModes.off }, { id: 'tell', label: s.idleModes.tell }, { id: 'close', label: s.idleModes.close }]} /></div>
      </div>
      {view.log.length > 0 && (
        <section className="prog-log">
          <h4>{s.recent}</h4>
          <ul className="look-list">{view.log.slice(0, 4).map((one) => <li key={`${one.at}${one.program}`}><b title={one.program}>{one.program.split(' in ')[0]}</b><span>{[s.logWhat[one.what] ?? one.what, one.by === 'AGORA' ? s.byItself : one.by === 'operator' ? s.byYou : one.by].join(' · ')}</span><time>{formatTime(one.at, t.dateLocale)}</time></li>)}</ul>
        </section>
      )}
    </div>
  );
}

export function ProgramsCard() {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const s = t.programs;
  const mcpUrl = data.service.mcp_url;
  const box = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  const [view, setView] = useState<Programs | null | 'failed'>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [closing, setClosing] = useState<{ act: 'end' | 'close'; ids: string[]; names: string[] } | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [restFolded, setRestFolded] = useFolded('programs.rest', true);
  const [asked, setAsked] = useState(0);
  const now = view === null || view === 'failed' ? null : view;
  const acting = now?.acting != null && !now.acting.over;
  // In sight or not: nothing is read for a card nobody looks at.
  useEffect(() => {
    const element = box.current;
    if (element === null || typeof IntersectionObserver !== 'function') { setSeen(true); return undefined; }
    const watch = new IntersectionObserver((entries) => setSeen(entries.some((entry) => entry.isIntersecting)));
    watch.observe(element);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (mcpUrl === undefined || !seen) return undefined;
    let live = true;
    const load = () => { if (!document.hidden) void api.programs(mcpUrl, acting).then((next) => { if (live) setView(next); }, () => { if (live) setView((old) => old ?? 'failed'); }); };
    load();
    const timer = window.setInterval(load, acting ? 1500 : 10_000);
    document.addEventListener('visibilitychange', load);
    return () => { live = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [api, mcpUrl, seen, acting, asked]);
  // When the work in the background is through: what came of it, in one sentence.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !acting && now?.acting != null) {
      const results = now.acting.results;
      const count = (...states: string[]) => results.filter((one) => states.includes(one.state)).length;
      const stays = count('stays', 'partly');
      notify(stays > 0 ? 'danger' : 'ok', s.done(count('ended'), count('eased'), count('asked'), stays));
      setAsked((value) => value + 1);
    }
    was.current = acting;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acting]);
  if (mcpUrl === undefined) return null;
  const act = async (name: 'end' | 'ease' | 'keep' | 'unkeep' | 'close', ids: string[]) => {
    try {
      setView(await api.programsAct(mcpUrl, { act: name, ids }));
      setPicked((old) => old.filter((id) => !ids.includes(id)));
      if (name === 'keep' || name === 'unkeep') notify('ok', name === 'keep' ? s.kept(ids.length) : s.unkept);
      return true;
    } catch (error) {
      notify('danger', t.errors.actionFailed(error instanceof Error ? error.message : String(error)));
      return false;
    }
  };
  const groups = now?.groups ?? [];
  const needs = groups.filter((one) => (NEEDS.includes(one.state) || (one.state === 'helper' && one.why !== undefined)) && !one.spared);
  const fine = groups.filter((one) => !needs.includes(one));
  const others: ProgramOther[] = now?.others ?? [];
  const chosen = needs.filter((one) => picked.includes(one.id));
  const all = needs.length > 0 && chosen.length === needs.length;
  const results = new Map((now?.acting?.results ?? []).map((one) => [one.id, s.results[one.state] ?? one.state]));
  const computer = now?.computer;
  const meter = now?.meter ?? [];
  const used = computer === undefined ? 0 : computer.memory.total - computer.memory.free;
  const rest = fine.length + others.length;
  return (
    <section className="run-section prog" ref={box} aria-label={s.title}>
      <div className="run-section-head">
        <h2>{s.title}{now !== null && needs.length > 0 && <span className="muted small">{s.needCount(needs.length)}</span>}</h2>
        {now !== null && <MoreButton open={limitsOpen} onToggle={() => setLimitsOpen((value) => !value)} label={s.limitsMore} />}
      </div>
      <div className="run-card prog-card">
        {view === null ? <p className="muted run-empty prog-wait">{t.folders.loading}</p> : now === null || computer === undefined ? <p className="muted run-empty prog-wait">{t.places.readFailed}</p> : (
          <>
            <div className="prog-gauges">
              <Gauge name={s.cpu} value={computer.cpu} note={s.cpuNote(computer.cores, Math.round(computer.mean))} points={meter.map((one): [number, number] => [one[0] / 1000, one[1]])} trend={s.trend(s.cpu)} />
              <Gauge name={s.gpu} value={computer.gpu?.percent ?? null} note={computer.gpu === null ? s.noGpu : s.memoryOf(bytesText(computer.gpu.used), bytesText(computer.gpu.total))} points={meter.map((one): [number, number] => [one[0] / 1000, one[2] ?? 0])} trend={s.trend(s.gpu)} />
              <Gauge name={s.memory} value={computer.memory.total > 0 ? (used / computer.memory.total) * 100 : null} note={s.memoryOf(bytesText(used), bytesText(computer.memory.total))} points={meter.map((one): [number, number] => [one[0] / 1000, one[3]])} trend={s.trend(s.memory)} />
            </div>
            <Own view={now} />
            <Fold open={limitsOpen}><Limits view={now} mcpUrl={mcpUrl} onSaved={() => setAsked((value) => value + 1)} /></Fold>
            {acting && now.acting != null && <Progress text={s.acting(now.acting.done, now.acting.total)} done={now.acting.done} of={now.acting.total} />}
            {needs.length === 0 ? <p className="cloud-empty place-clear prog-clear"><Icon name="check" size={14} />{s.nothing}</p> : (
              <>
                <div className="place-bar" role="toolbar" aria-label={s.title}>
                  <label className="place-bar-all">
                    <Check checked={all} mixed={chosen.length > 0 && !all} label={all ? t.places.pickNone : t.places.pickAll(needs.length)} onChange={(on) => setPicked(on ? needs.map((one) => one.id) : [])} />
                    <span>{chosen.length > 0 ? s.picked(chosen.length) : t.places.pickAll(needs.length)}</span>
                  </label>
                  {chosen.length > 0 && (
                    <>
                      <ActionButton className="btn btn-sm bar-act" disabled={acting} onAction={() => act('keep', chosen.map((one) => one.id))}>{s.keep}</ActionButton>
                      <ActionButton className="btn btn-sm bar-act" disabled={acting} onAction={() => act('ease', chosen.map((one) => one.id))}>{s.ease}</ActionButton>
                      <button type="button" className="btn btn-sm place-danger bar-act" disabled={acting} onClick={() => setClosing({ act: 'end', ids: chosen.map((one) => one.id), names: chosen.map((one) => one.does ?? one.name) })}>{s.end(chosen.length)}</button>
                    </>
                  )}
                </div>
                <ul className="place-rows place-scroll">{needs.map((one) => <ProgramLine key={one.id} one={one} picked={picked.includes(one.id)} onPick={(on) => setPicked((old) => (on ? [...old, one.id] : old.filter((id) => id !== one.id)))} result={results.get(one.id)} />)}</ul>
              </>
            )}
            {rest > 0 && (
              <div className={`prog-rest ${restFolded ? '' : 'is-open'}`}>
                <button type="button" className="following-head" aria-expanded={!restFolded} onClick={() => setRestFolded(!restFolded)}><b>{s.rest(rest)}</b><Icon name="down" size={14} /></button>
                <Fold open={!restFolded}>
                  <ul className="place-rows place-scroll prog-fine">
                    {fine.map((one) => (
                      <li className="place-row" key={one.id}><div className="place-line prog-line is-fine">
                        {one.app !== null && PROVIDER[one.app] !== undefined ? <ProviderMark provider={PROVIDER[one.app]} size="sm" /> : <span className="old-icon"><Icon name="terminal" size={15} /></span>}
                        <span className="place-name"><b title={one.cwd ?? undefined}>{one.does ?? one.name}</b><small>{[one.owner ?? (one.app === null ? null : clientDisplayName(one.app)), one.spared ? s.spared : s.states[one.state] ?? one.state, one.low ? s.low : null].filter(Boolean).join(' · ')}</small></span>
                        <span className="place-size">{s.cpuUse(Math.round(one.cpu))}<small>{bytesText(one.memory)}</small></span>
                        {one.spared ? <ActionButton className="btn btn-sm btn-quiet prog-act" onAction={() => act('unkeep', [one.id])}>{s.unkeep}</ActionButton> : <span className="prog-act" />}
                      </div></li>
                    ))}
                    {others.map((one) => (
                      <li className="place-row" key={one.ids.join()}><div className="place-line prog-line is-fine">
                        <span className="old-icon"><Icon name={one.service ? 'sliders' : 'panel'} size={15} /></span>
                        <span className="place-name"><b>{one.name}</b><small>{[one.service ? s.service : s.other, one.members > 1 ? s.members(one.members) : null].filter(Boolean).join(' · ')}</small></span>
                        <span className="place-size">{one.gpu > one.cpu ? s.gpuUse(Math.round(one.gpu)) : s.cpuUse(Math.round(one.cpu))}<small>{bytesText(one.memory)}</small></span>
                        {one.window && !one.service ? <button type="button" className="btn btn-sm btn-quiet prog-act" disabled={acting} onClick={() => setClosing({ act: 'close', ids: one.ids, names: [one.name] })}>{s.askClose}</button> : <span className="prog-act" />}
                      </div></li>
                    ))}
                  </ul>
                </Fold>
              </div>
            )}
          </>
        )}
      </div>
      {closing !== null && (
        <ConfirmDialog title={closing.act === 'end' ? s.endTitle(closing.ids.length) : s.closeTitle(closing.names[0])} message={closing.act === 'end' ? s.endMessage : s.closeMessage} confirmLabel={closing.act === 'end' ? s.endConfirm : s.askClose} onClose={() => setClosing(null)} onConfirm={() => act(closing.act, closing.ids)}>
          {closing.act === 'end' && <ul className="place-confirm">{closing.names.map((name, index) => <li key={`${name}${index}`}><span className="mono">{name}</span></li>)}</ul>}
        </ConfirmDialog>
      )}
    </section>
  );
}
