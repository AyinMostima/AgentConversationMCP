// What is set up once for Google Colab and Thunder Compute, the Google Drive access that Thunder and
// the supercomputer share, and the sources of code. The Cloud page shows what comes of it.
import { useEffect, useState } from 'react';
import type { ColabPlaygroundStatus, ThunderSettings, ThunderState } from './api';
import { useConsole } from './App';
import { useCached } from './cached';
import { CodeSources } from './CodeSources';
import { ActionButton, Icon, MoreButton, Pill, Switch, formatTime } from './format';
import { useI18n } from './i18n';
import { AmountField, FieldRow, Group, Row } from './SettingParts';
import { thunderError } from './Thunder';
import { ThunderSetup } from './ThunderSetup';

const COLAB_PLAYGROUND_DOWNLOAD = 'https://github.com/scarletkc/colab-playground/releases/latest';
const HOSTED_MCP = 'claude mcp add --transport http thunder-compute https://www.thundercompute.com/mcp';

/**
 * Colab Playground, a desktop app beside this service that the sessions operate through a
 * connector of its own: whether it is installed and running, what it lets programs do, and a
 * button that opens it. Only on the machine the service runs on; what programs may do is
 * switched in the app itself, never from here.
 */
function ColabPlayground() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url;
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const [status, setStatus] = useState<ColabPlaygroundStatus | 'failed' | null>(null);
  const [open, setOpen] = useState(false);
  const check = () => {
    if (mcpUrl === undefined) {
      return Promise.resolve();
    }
    setStatus(null);
    return api.colabPlayground(mcpUrl).then(setStatus, () => setStatus('failed'));
  };
  useEffect(() => {
    if (local) {
      void check();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpUrl]);
  if (mcpUrl === undefined || !local) {
    return null;
  }
  const known = status !== null && status !== 'failed' ? status : undefined;
  const summary =
    status === null ? t.settings.colabChecking
    : status === 'failed' ? t.settings.colabUnknown
    : !status.installed ? t.settings.colabMissing
    : status.running !== true ? t.settings.colabStopped
    : status.control !== 'on' ? t.settings.colabControlOff
    : status.changes !== 'on' ? t.settings.colabReadOnly
    : t.settings.colabReady;
  const tone = known === undefined ? 'muted' : !known.installed || known.running !== true ? 'muted' : known.control !== 'on' ? 'warn' : known.changes !== 'on' ? 'info' : 'ok';
  return (
    <Row
      title="Colab Playground"
      note={<Pill tone={tone}>{summary}</Pill>}
      below={open && (
        <div className="setting-line-below">
          <p className="muted small">{t.settings.colabIntro}</p>
          {known !== undefined && known.installed && (
            <dl className="facts facts-stack">
              <div><dt>{t.settings.colabProgram}</dt><dd className="mono wrap">{known.exe}{known.version !== null ? ` · ${known.version}` : ''}</dd></div>
              <div><dt>{t.settings.colabReading}</dt><dd>{known.control === 'on' ? t.settings.colabAllowed : t.settings.colabNotAllowed}</dd></div>
              <div><dt>{t.settings.colabChanging}</dt><dd>{known.changes === 'on' ? t.settings.colabAllowed : t.settings.colabNotAllowed}</dd></div>
            </dl>
          )}
          {known !== undefined && known.installed && known.changes !== 'on' && <p className="muted small">{t.settings.colabHowToAllow}</p>}
          <div className="row-actions">
            <ActionButton className="btn btn-quiet btn-sm" onAction={check}>{t.settings.colabRecheck}</ActionButton>
          </div>
        </div>
      )}
    >
      <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.colabDetailsAria} />
      {known !== undefined && !known.installed ? (
        <a className="btn btn-sm" href={COLAB_PLAYGROUND_DOWNLOAD} target="_blank" rel="noreferrer noopener">{t.settings.colabDownload}</a>
      ) : (
        <ActionButton className="btn btn-sm" disabled={known === undefined} onAction={() => run(() => api.colabPlayground(mcpUrl, true), t.settings.colabOpened).then((after) => after !== undefined && setStatus(after))}>{t.settings.colabOpen}</ActionButton>
      )}
    </Row>
  );
}

/** Whether sessions may operate Colab and Thunder; the core holds it. */
function SessionsRow({ on, title, note, said, set }: { on: boolean; title: string; note: string; said: (on: boolean) => string; set: (on: boolean) => Promise<unknown> }) {
  const { run } = useConsole();
  return (
    <Row title={title} note={note}>
      <Switch checked={on} label={title} onChange={(next) => run(() => set(next), said(next))} />
    </Row>
  );
}

type Edits = Partial<Record<'max_instances' | 'max_gpus' | 'max_per_hour_usd' | 'remind_after_hours' | 'auto_delete_after_hours' | 'idle_minutes' | 'idle_action' | 'template' | 'disk_gb' | 'ssh_user' | 'credit', string>>;
// May be left empty: not limited, not done.
const MAY_BE_EMPTY = ['max_instances', 'max_gpus', 'auto_delete_after_hours', 'credit'];

/** The most AGORA may start on Thunder, what happens to idle instances, and what new ones are like. */
function ThunderLimits({ state, onChanged }: { state: ThunderState; onChanged: () => Promise<unknown> }) {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  // Only what was touched: a new reading changes the rest under it.
  const [edits, setEdits] = useState<Edits>({});
  const { limits, idle, defaults, ssh_user } = state.settings;
  const now: Required<Edits> = {
    max_instances: String(limits.max_instances ?? ''), max_gpus: String(limits.max_gpus ?? ''), max_per_hour_usd: String(limits.max_per_hour_usd),
    remind_after_hours: String(idle.remind_after_hours), auto_delete_after_hours: String(idle.auto_delete_after_hours ?? ''), idle_minutes: String(idle.idle_minutes), idle_action: idle.idle_action,
    template: defaults.template, disk_gb: String(defaults.disk_gb), ssh_user,
    credit: state.credit_alert !== null ? String(state.credit_alert.amount_cents / 100) : '',
    ...edits,
  };
  const missing = (Object.keys(edits) as (keyof Edits)[]).some((key) => now[key].trim() === '' && !MAY_BE_EMPTY.includes(key));
  const whole = (text: string) => (text.trim() === '' ? null : Number(text));
  const save = async () => {
    try {
      const { credit, ...rest } = edits;
      if (Object.keys(rest).length > 0) {
        await api.thunderSettings(data.service.mcp_url!, {
          limits: { ...limits, max_instances: whole(now.max_instances), max_gpus: whole(now.max_gpus), max_per_hour_usd: Number(now.max_per_hour_usd) },
          idle: { ...idle, remind_after_hours: Number(now.remind_after_hours), auto_delete_after_hours: whole(now.auto_delete_after_hours), idle_minutes: Number(now.idle_minutes), idle_action: now.idle_action as ThunderSettings['idle']['idle_action'] },
          defaults: { ...defaults, template: now.template.trim(), disk_gb: Number(now.disk_gb) },
          ssh_user: now.ssh_user.trim(),
        });
      }
      if (credit !== undefined) await api.thunderCreditAlert(data.service.mcp_url!, credit.trim() === '' ? null : Math.round(Number(credit) * 100));
      await onChanged();
      setEdits({});
      notify('ok', t.thunder.settingsSaved);
    } catch (error) {
      notify('danger', thunderError(error, t));
    }
  };
  const put = (key: keyof Edits) => (event: { target: { value: string } }) => setEdits({ ...edits, [key]: event.target.value });
  const figure = (key: keyof Edits, label: string, min: number, max: number, step: number, empty?: string) => (
    <label className="field">
      <span>{label}</span>
      <input type="number" min={min} max={max} step={step} placeholder={empty} value={now[key]} onChange={put(key)} />
    </label>
  );
  const text = (key: keyof Edits, label: string) => (
    <label className="field">
      <span>{label}</span>
      <input type="text" spellCheck={false} value={now[key]} onChange={put(key)} />
    </label>
  );
  const { ssh } = state.setup;
  const s = t.settings.cloudSet;
  return (
    <>
      <FieldRow title={s.most}>
        {figure('max_instances', s.instances, 0, 16, 1, t.thunder.unlimited)}
        {figure('max_gpus', 'GPU', 0, 64, 1, t.thunder.unlimited)}
        {figure('max_per_hour_usd', s.perHour, 0, 500, 0.01)}
      </FieldRow>
      <FieldRow title={s.running}>
        {figure('remind_after_hours', s.remindAfter, 0.25, 72, 0.25)}
        {figure('auto_delete_after_hours', s.deleteAfter, 0.25, 168, 0.25, s.never)}
      </FieldRow>
      <FieldRow title={s.idle}>
        {figure('idle_minutes', s.idleAfter, 10, 720, 1)}
        <label className="field">
          <span>{s.idleThen}</span>
          <select value={now.idle_action} onChange={put('idle_action')}>
            <option value="remind">{t.thunder.idleRemind}</option>
            <option value="delete">{t.thunder.idleDelete}</option>
            <option value="off">{s.nothing}</option>
          </select>
        </label>
      </FieldRow>
      <FieldRow title={s.fresh} note={ssh.found && ssh.key ? undefined : t.thunder.sshMissing}>
        {text('template', s.template)}
        {figure('disk_gb', s.disk, 10, 4000, 1)}
        {text('ssh_user', t.thunder.sshUser)}
      </FieldRow>
      <FieldRow title={s.credit}>
        {figure('credit', s.creditBelow, 0.01, 100000, 0.01, s.never)}
      </FieldRow>
      <div className="setting-line hpc-limits-save"><ActionButton className="btn btn-primary" disabled={Object.keys(edits).length === 0 || missing} onAction={save}>{t.common.save}</ActionButton></div>
    </>
  );
}

function Thunder() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url;
  const { value: state, refresh } = useCached<ThunderState>(mcpUrl === undefined ? undefined : `thunder:${mcpUrl}`, mcpUrl === undefined ? undefined : () => api.thunderState(mcpUrl));
  const [entering, setEntering] = useState(false);
  const [copied, setCopied] = useState(false);
  const again = () => refresh().catch(() => undefined);
  const s = t.settings.cloudSet;
  const balance = state?.balance ?? null;
  return (
    <Group id="thunder" title="Thunder Compute" hint={s.thunderHint}>
      <ThunderSetup onChange={() => void again()}>
        <details className="closed thunder-mcp-more">
          <summary>{t.thunder.hostedMcp}</summary>
          <div className="thunder-mcp-note">
            <code>{HOSTED_MCP}</code>
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => void navigator.clipboard.writeText(HOSTED_MCP).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1600); })}><Icon name="copy" size={14} />{copied ? t.thunder.copiedCommand : t.thunder.copyCommand}</button>
          </div>
        </details>
      </ThunderSetup>
      <SessionsRow on={data.settings.thunder_sessions !== false} title={t.thunder.sessions} note={s.thunderSessionsHint} said={(on) => (on ? t.thunder.sessionsOn : t.thunder.sessionsOff)} set={(on) => api.setThunderSessions(on)} />
      {state !== null && (
        <Row title={t.cloud.tileBalance} note={entering ? t.cloud.balanceKeys : balance === null ? t.cloud.balanceWhy : t.cloud.balanceEnteredAt(`$${balance.entered_usd.toFixed(2)}`, formatTime(balance.entered_at, t.dateLocale))}>
          {entering ? (
            <AmountField sign="$" was={balance?.estimate_usd ?? null} label={t.cloud.balanceField} onClose={() => setEntering(false)} save={(usd) => run(() => api.thunderBalance(mcpUrl!, usd), t.cloud.balanceSaved).then(async (next) => { if (next !== undefined) await again(); return next; })} />
          ) : (
            <>
              {balance !== null && <span className="hpc-amount">{`$${Math.max(0, balance.estimate_usd).toFixed(2)}`}</span>}
              <button type="button" className="btn btn-quiet btn-sm" onClick={() => setEntering(true)}>{balance === null ? t.cloud.balanceEnter : t.hpc.balanceUpdate}</button>
            </>
          )}
        </Row>
      )}
      {state !== null && <ThunderLimits state={state} onChanged={refresh} />}
    </Group>
  );
}

export function CloudSettings() {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const s = t.settings.cloudSet;
  return (
    <div className="setting-groups">
      <Group id="drive" title="Google Drive" hint={s.driveHint}>
        <ThunderSetup part="drive" />
      </Group>
      <Group id="colab" title="Google Colab" hint={s.colabHint}>
        <ColabPlayground />
        <SessionsRow on={data.settings.colab_sessions !== false} title={t.running.colabSessions} note={s.colabSessionsHint} said={(on) => (on ? t.running.colabSessionsOn : t.running.colabSessionsOff)} set={(on) => api.setColabSessions(on)} />
      </Group>
      <Thunder />
      <CodeSources />
    </div>
  );
}
