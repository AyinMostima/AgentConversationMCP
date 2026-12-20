// Settings view: interface language, route diagnostics, rate limits, Grok Bot
// prefill target, optional ngrok remote access, and service restart control.
import { useContext, useEffect, useRef, useState } from 'react';
import type { ClientHook, ColabPlaygroundStatus, Companions as CompanionsState, RoleEntry } from './api';
import { ConfirmDialog, useConsole } from './App';
import { CodeSources } from './CodeSources';
import { ActionButton, AvatarContext, CLIENT_OF_PROVIDER, CopyButton, Icon, MoreButton, Pill, ProviderMark, Segmented, SubmitButton, Switch, avatarSlot, formatTime, useBusy } from './format';
import { useI18n, type LanguagePref, type Messages } from './i18n';
import { ThunderSetup } from './ThunderSetup';

/** Console language selector: Auto (browser locale), English, or Simplified Chinese. */
function LanguageSetting() {
  const { pref, locale, setPref, t } = useI18n();
  const resolved = locale === 'en' ? t.settings.resolvedEn : t.settings.resolvedZh;
  return (
    <section className="setting">
      <Icon name="lang" size={18} />
      <div>
        <strong>{t.settings.languageTitle}</strong>
        <p>{pref === 'auto' ? t.settings.languageDescAuto(resolved) : t.settings.languageDescManual(resolved)}</p>
      </div>
      <Segmented<LanguagePref>
        size="sm"
        label={t.settings.languageAria}
        value={pref}
        onChange={setPref}
        options={[
          { id: 'auto', label: t.settings.langAuto },
          { id: 'en', label: t.settings.langEn },
          { id: 'zh-CN', label: t.settings.langZh },
        ]}
      />
    </section>
  );
}

/** One face and one name: an application, or the operator. Both can be changed; the built-in face comes back on request. */
function IdentityRow({ provider, name, fallback, onRename }: { provider: string | null; name: string; fallback: string; onRename: (name: string) => Promise<unknown> }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const avatars = useContext(AvatarContext);
  const slot = avatarSlot(provider);
  const picker = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(name);
  useEffect(() => {
    setDraft(name);
  }, [name]);
  const [busy, track] = useBusy();
  // The picture is on its way to the service: the face dims and takes no other until it is there.
  const [uploading, trackUpload] = useBusy();
  const custom = avatars.custom[slot] !== undefined;
  return (
    <li className="identity-row">
      <button type="button" className={`identity-face ${uploading ? 'is-busy' : ''}`} disabled={uploading} aria-busy={uploading} title={t.settings.avatarChange} aria-label={t.settings.avatarChangeAria(name === '' ? fallback : name)} onClick={() => picker.current?.click()}>
        <ProviderMark provider={provider} />
      </button>
      <input
        ref={picker}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file !== undefined) {
            void trackUpload(run(() => api.uploadAvatar(slot, file), t.settings.avatarChanged));
          }
        }}
      />
      <form
        className="identity-name"
        onSubmit={(event) => {
          event.preventDefault();
          void track(onRename(draft.trim()));
        }}
      >
        <input value={draft} maxLength={40} placeholder={fallback} aria-label={t.settings.nameAria(fallback)} spellCheck={false} onChange={(event) => setDraft(event.target.value)} />
        {draft.trim() !== name && <SubmitButton busy={busy} disabled={provider !== null && draft.trim() === ''}>{t.common.save}</SubmitButton>}
      </form>
      <button type="button" className={`btn btn-quiet btn-small ${uploading ? 'is-busy' : ''}`} disabled={uploading} aria-busy={uploading} onClick={() => picker.current?.click()}>{t.settings.avatarChange}</button>
      {custom && <ActionButton className="btn btn-quiet btn-small" onAction={() => run(() => api.removeAvatar(slot), t.settings.avatarRestored)}>{t.settings.avatarRestore}</ActionButton>}
    </li>
  );
}

/** Faces and names in the console: a switch for the faces, and each of them to change. */
function Identities() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const replaced = Object.keys(data.avatars ?? {}).length;
  // One row per provider: its agents share a face.
  const seen = new Set<string>();
  const agents = data.agents.filter((agent) => !seen.has(agent.provider) && seen.add(agent.provider));
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="agents" size={18} />
        <div>
          <strong>{t.settings.identitiesTitle}</strong>
          <p>{data.settings.avatars_enabled ? t.settings.identitiesOn(replaced) : t.settings.identitiesOff}</p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.identitiesEditAria} />
        <Switch checked={data.settings.avatars_enabled} label={t.settings.identitiesSwitch} onChange={(enabled) => run(() => api.setAvatarsEnabled(enabled), enabled ? t.settings.avatarsShown : t.settings.avatarsHidden)} />
      </div>
      {open && (
        <div className="hook-form">
          <p className="muted small">{t.settings.identitiesIntro}</p>
          <ul className="identity-list">
            <IdentityRow key="operator" provider={null} name={data.settings.operator_name} fallback={t.settings.operatorDefault} onRename={(name) => run(() => api.setOperatorName(name), t.settings.nameSaved)} />
            {agents.map((agent) => (
              <IdentityRow key={agent.agent_id} provider={agent.provider} name={agent.display_name} fallback={agent.display_name} onRename={(name) => run(() => api.renameAgent(agent.agent_id, name), t.settings.nameSaved)} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/** The operator's standing rules for every session: shown to each conversation once, and again when changed. */
function SharedRules() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const current = data.settings.shared_rules;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(current);
  const [busy, track] = useBusy();
  const lines = current.split('\n').filter((line) => line.trim() !== '').length;
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="check" size={18} />
        <div>
          <strong>{t.settings.rulesTitle}</strong>
          <p>{current.trim() === '' ? t.settings.rulesNone : t.settings.rulesSome(lines, formatTime(data.settings.shared_rules_at, t.dateLocale))}</p>
        </div>
        <MoreButton
          open={open}
          onToggle={() => {
            setText(current);
            setOpen((value) => !value);
          }}
          label={t.settings.rulesEditAria}
        />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            void track(run(() => api.setSharedRules(text.trim()), t.settings.rulesSaved)).then((saved) => saved !== undefined && setOpen(false));
          }}
        >
          <p className="muted small">{t.settings.rulesIntro}</p>
          <textarea className="rules-text" rows={7} maxLength={6000} value={text} placeholder={t.settings.rulesPlaceholder} aria-label={t.settings.rulesTitle} onChange={(event) => setText(event.target.value)} />
          <div className="row-actions">
            <SubmitButton busy={busy} disabled={text.trim() === current.trim()}>{t.common.save}</SubmitButton>
          </div>
        </form>
      )}
    </section>
  );
}

// As the service counts it: a role is a sentence or two, measured in bytes.
const ROLE_BYTES = 400;
const ROLE_STAND_INS = 4;

/** One agent's reference role: what it is usually used for, and who takes that work when it is out of quota. */
function RoleRow({ entry, others }: { entry: RoleEntry; others: RoleEntry[] }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [role, setRole] = useState(entry.role);
  const [standIns, setStandIns] = useState(entry.substitutes);
  const stored = entry.substitutes.join(',');
  useEffect(() => {
    setRole(entry.role);
    setStandIns(entry.substitutes);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.role, stored]);
  const [busy, track] = useBusy();
  const changed = role.trim() !== entry.role || standIns.join(',') !== stored;
  const tooLong = new TextEncoder().encode(role.trim()).length > ROLE_BYTES;
  const nameOf = (id: string) => others.find((other) => other.agent_id === id)?.display_name ?? id;
  const free = others.filter((other) => !standIns.includes(other.agent_id));
  // The built-in roles are written for the sessions, in English; the console says the same in its own language.
  const gloss = entry.customized ? '' : ((t.settings.roleDefaults as Record<string, string>)[entry.agent_id] ?? '');
  return (
    <li className="role-row">
      <ProviderMark provider={entry.provider} />
      <form
        className="role-form"
        onSubmit={(event) => {
          event.preventDefault();
          void track(run(() => api.setRoles({ [entry.agent_id]: { role: role.trim(), substitutes: standIns } }), t.settings.roleSaved));
        }}
      >
        <div className="role-head">
          <strong>{entry.display_name}</strong>
          {entry.customized && <span className="tag">{t.settings.roleCustomTag}</span>}
          {changed && <SubmitButton busy={busy} disabled={tooLong}>{t.common.save}</SubmitButton>}
        </div>
        <textarea className="role-text" rows={2} value={role} placeholder={t.settings.rolePlaceholder} aria-label={t.settings.roleAria(entry.display_name)} onChange={(event) => setRole(event.target.value.replace(/\n/g, ' '))} />
        {tooLong && <p className="small role-warn">{t.settings.roleTooLong}</p>}
        {gloss !== '' && !changed && <p className="muted small">{gloss}</p>}
        <div className="role-stand-ins">
          <span className="muted small">{t.settings.roleStandIns}</span>
          {standIns.length === 0 && <span className="muted small">{t.settings.roleNoStandIn}</span>}
          {standIns.map((id, index) => (
            <button key={id} type="button" className="tag role-chip" title={t.settings.roleRemoveStandIn(nameOf(id))} aria-label={t.settings.roleRemoveStandIn(nameOf(id))} onClick={() => setStandIns(standIns.filter((other) => other !== id))}>
              {index + 1}. {nameOf(id)}
              <Icon name="close" size={11} />
            </button>
          ))}
          {standIns.length < ROLE_STAND_INS && free.length > 0 && (
            <select className="role-add" value="" aria-label={t.settings.roleAddStandIn(entry.display_name)} onChange={(event) => event.target.value !== '' && setStandIns([...standIns, event.target.value])}>
              <option value="">{t.settings.roleAdd}</option>
              {free.map((other) => (
                <option key={other.agent_id} value={other.agent_id}>{other.display_name}</option>
              ))}
            </select>
          )}
        </div>
      </form>
    </li>
  );
}

/** Reference roles: what each agent is usually for and who stands in for it. A reference for the sessions, not a rule. */
function Roles() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const roles = data.roles;
  if (roles === undefined) {
    return null;
  }
  const changed = roles.agents.filter((entry) => entry.customized).length;
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="sliders" size={18} />
        <div>
          <strong>{t.settings.rolesTitle}</strong>
          <p>{roles.customized ? t.settings.rolesCustom(changed) : t.settings.rolesDefault}</p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.rolesEditAria} />
      </div>
      {open && (
        <div className="hook-form role-panel">
          <p className="muted small">{t.settings.rolesIntro}</p>
          <ul className="role-list">
            {roles.agents.map((entry) => (
              <RoleRow key={entry.agent_id} entry={entry} others={roles.agents.filter((other) => other.agent_id !== entry.agent_id)} />
            ))}
          </ul>
          {roles.customized && (
            <div className="row-actions">
              <button type="button" className="btn btn-quiet" onClick={() => setRestoring(true)}>{t.settings.rolesRestore}</button>
              {restoring && (
                <ConfirmDialog
                  title={t.settings.rolesRestore}
                  message={t.settings.rolesRestoreMessage}
                  confirmLabel={t.settings.rolesRestore}
                  onClose={() => setRestoring(false)}
                  onConfirm={() => run(() => api.restoreRoles(), t.settings.rolesRestored).then(() => setRestoring(false))}
                />
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const COLAB_PLAYGROUND_DOWNLOAD = 'https://github.com/scarletkc/colab-playground/releases/latest';

/** Where what sessions write goes: task channels they open themselves, and a lobby that is not pushed to everybody. */
function Traffic() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const rows = [
    { key: 'agent_channels' as const, on: data.settings.agent_channels !== false, title: t.settings.channelsTitle, hint: t.settings.channelsHint, done: [t.settings.channelsOn, t.settings.channelsOff] },
    { key: 'quiet_lobby' as const, on: data.settings.quiet_lobby === true, title: t.settings.quietTitle, hint: t.settings.quietHint, done: [t.settings.quietOn, t.settings.quietOff] },
  ];
  return (
    <section className="setting setting-stack">
      {rows.map((row, index) => (
        <div className="setting-row" key={row.key}>
          {index === 0 ? <Icon name="chat" size={18} /> : <span className="setting-gap" />}
          <div>
            <strong>{row.title}</strong>
            <p>{row.hint}</p>
          </div>
          <Switch checked={row.on} label={row.title} onChange={(next) => run(() => api.setTraffic(row.key, next), next ? row.done[0] : row.done[1])} />
        </div>
      ))}
    </section>
  );
}

/** The desktop programs beside the service: whether each is started with it. */
function Companions() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url;
  // Whether they are installed and run is the gateway's to say, which answers its own machine only.
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const [found, setFound] = useState<CompanionsState | null>(null);
  useEffect(() => {
    if (local) {
      api.companions(mcpUrl).then(setFound, () => setFound(null));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mcpUrl]);
  const programs = [
    { key: 'colab' as const, name: 'Colab Playground', on: data.settings.autostart_colab !== false },
    { key: 'cockpit' as const, name: 'Cockpit Tools', on: data.settings.autostart_cockpit !== false },
  ];
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="restart" size={18} />
        <div>
          <strong>{t.settings.companionsTitle}</strong>
          <p>{t.settings.companionsHint}</p>
        </div>
      </div>
      <ul className="companions">
        {programs.map((program) => {
          const state = found?.[program.key];
          return (
            <li key={program.key}>
              <span>{program.name}</span>
              {state !== undefined && <Pill tone={!state.installed ? 'muted' : state.running ? 'ok' : 'muted'}>{!state.installed ? t.settings.companionMissing : state.running ? t.settings.companionRunning : t.settings.companionStopped}</Pill>}
              <Switch
                checked={program.on && state?.installed !== false}
                disabled={state?.installed === false}
                label={t.settings.companionAria(program.name)}
                onChange={(next) => run(() => api.setAutostart(program.key, next), next ? t.settings.companionOn(program.name) : t.settings.companionOff(program.name))}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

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
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="link" size={18} />
        <div>
          <strong>Colab Playground</strong>
          <p><Pill tone={tone}>{summary}</Pill></p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.colabDetailsAria} />
        {known !== undefined && !known.installed ? (
          <a className="btn" href={COLAB_PLAYGROUND_DOWNLOAD} target="_blank" rel="noreferrer noopener">{t.settings.colabDownload}</a>
        ) : (
          <ActionButton className="btn" disabled={known === undefined} onAction={() => run(() => api.colabPlayground(mcpUrl, true), t.settings.colabOpened).then((after) => after !== undefined && setStatus(after))}>{t.settings.colabOpen}</ActionButton>
        )}
      </div>
      {open && (
        <div className="hook-form">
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
            <ActionButton className="btn btn-quiet" onAction={check}>{t.settings.colabRecheck}</ActionButton>
          </div>
        </div>
      )}
    </section>
  );
}

/** Per-session rate limits and duplicate collapsing controls. */
function FloodControl() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const current = data.settings;
  const [open, setOpen] = useState(false);
  const [perMinute, setPerMinute] = useState(String(current.message_rate_per_minute));
  const [perHour, setPerHour] = useState(String(current.message_rate_per_hour));
  const [window_, setWindow] = useState(String(current.duplicate_window_seconds));
  const [urgent, setUrgent] = useState(String(current.urgent_per_hour));
  const [busy, track] = useBusy();
  const whole = (text: string) => /^\d+$/.test(text.trim());
  const describe = (value: number, unit: string) => (value === 0 ? t.settings.unlimited : `${value} ${unit}`);
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="filter" size={18} />
        <div>
          <strong>{t.settings.floodTitle}</strong>
          <p>
            {t.settings.floodSummary(
              describe(current.message_rate_per_minute, t.settings.perMinUnit),
              describe(current.message_rate_per_hour, t.settings.perHourUnit),
              current.duplicate_window_seconds,
              describe(current.urgent_per_hour, t.settings.perHourUnit),
            )}
          </p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.adjustLimitsAria} />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            void track(
              run(
                () => api.setLimits({ message_rate_per_minute: Number(perMinute), message_rate_per_hour: Number(perHour), duplicate_window_seconds: Number(window_), urgent_per_hour: Number(urgent) }),
                t.settings.limitsUpdated,
              ),
            );
          }}
        >
          <p className="muted small">{t.settings.floodIntro}</p>
          <div className="field-row">
            <label className="field">
              <span>{t.settings.perMinLabel}</span>
              <input inputMode="numeric" value={perMinute} onChange={(event) => setPerMinute(event.target.value)} />
            </label>
            <label className="field">
              <span>{t.settings.perHourLabel}</span>
              <input inputMode="numeric" value={perHour} onChange={(event) => setPerHour(event.target.value)} />
            </label>
            <label className="field">
              <span>{t.settings.dupWindowLabel}</span>
              <input inputMode="numeric" value={window_} onChange={(event) => setWindow(event.target.value)} />
            </label>
            <label className="field">
              <span>{t.settings.urgentPerHourLabel}</span>
              <input inputMode="numeric" value={urgent} onChange={(event) => setUrgent(event.target.value)} />
            </label>
          </div>
          <p className="muted small">{t.settings.urgentHint}</p>
          <div className="row-actions">
            <SubmitButton busy={busy} disabled={!whole(perMinute) || !whole(perHour) || !whole(window_) || !whole(urgent)}>{t.common.save}</SubmitButton>
          </div>
        </form>
      )}
    </section>
  );
}

/** Old messages to the archive file and quiet conversations put away: by itself every few hours, or now. */
function Tidying() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const tidy = data.settings.tidy;
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(String(tidy?.days ?? 7));
  const [busy, track] = useBusy();
  if (tidy === undefined) {
    return null;
  }
  const valid = /^\d+$/.test(days.trim()) && Number(days) <= 365;
  const last = tidy.last;
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="broom" size={18} />
        <div>
          <strong>{t.settings.tidyTitle}</strong>
          <p>
            {tidy.days === 0 ? t.settings.tidyOff : t.settings.tidySummary(tidy.days, tidy.every_hours)}
            {last !== null && ` ${t.settings.tidyLast(formatTime(last.at, t.dateLocale), last.archived_messages, last.put_away)}`}
          </p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.tidyAria} />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            void track(run(() => api.setTidyDays(Number(days)), t.settings.tidySaved));
          }}
        >
          <p className="muted small">{t.settings.tidyIntro}</p>
          <div className="field-row">
            <label className="field">
              <span>{t.settings.tidyDaysLabel}</span>
              <input inputMode="numeric" value={days} onChange={(event) => setDays(event.target.value)} />
            </label>
          </div>
          <p className="muted small">
            {t.settings.tidyWhere} <code>{tidy.archive_dir}</code>
          </p>
          <div className="row-actions">
            <SubmitButton busy={busy} disabled={!valid || Number(days) === tidy.days}>{t.common.save}</SubmitButton>
            <ActionButton disabled={tidy.days === 0} onAction={() => run(() => api.tidyNow(), t.settings.tidyDone)}>
              {t.settings.tidyNow}
            </ActionButton>
          </div>
        </form>
      )}
    </section>
  );
}

const COMPONENT_TONE: Record<string, string> = {
  missing: 'muted',
  installing: 'proposed',
  installed: 'ok',
  failed: 'danger',
};

/** The account the console is signed in to with a name and a password. */
function Account() {
  const { api, data, run, notify, adoptLogin } = useConsole();
  const { t } = useI18n();
  const account = data.account;
  const [open, setOpen] = useState(false);
  // Asked first: every device has to sign in again, this one included.
  const [signingOut, setSigningOut] = useState(false);
  const [username, setUsername] = useState(account?.username ?? '');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [current, setCurrent] = useState('');
  const [busy, track] = useBusy();
  // Signed in with the account, the current password is asked for; the installation's
  // credential may set a new one without it (a forgotten password).
  const needsCurrent = account !== null && data.authority === 'login';
  const mismatch = repeat !== '' && repeat !== password;
  const ready = username.trim() !== '' && password !== '' && repeat === password && (!needsCurrent || current !== '');
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="lock" size={18} />
        <div>
          <strong>{t.settings.accountTitle}</strong>
          <p className="wrap">{account === null ? t.settings.accountNone : t.settings.accountSummary(account.username)}</p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.accountAria} />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready) {
              return;
            }
            void track(
              api
                .setAccount({ username: username.trim(), password, ...(needsCurrent ? { current_password: current } : {}) })
                .then((login) => {
                  // The logins from before are over; this page goes on with the new one.
                  setPassword('');
                  setRepeat('');
                  setCurrent('');
                  notify('ok', t.settings.accountSaved);
                  adoptLogin(login.token);
                })
                .catch((failure: Error & { details?: Record<string, unknown>; code?: string }) =>
                  notify(
                    'danger',
                    failure.code === 'LOGIN_FAILED'
                      ? t.settings.accountWrongCurrent
                      : failure.details?.reason === 'password_short'
                        ? t.signIn.passwordShort(Number(failure.details.minimum ?? 8))
                        : failure.message,
                  ),
                ),
            );
          }}
        >
          <p className="muted small">{t.settings.accountHint}</p>
          <label className="field">
            <span>{t.signIn.usernameLabel}</span>
            <input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" spellCheck={false} autoCapitalize="none" />
          </label>
          {needsCurrent && (
            <label className="field">
              <span>{t.settings.accountCurrent}</span>
              <input type="password" value={current} onChange={(event) => setCurrent(event.target.value)} autoComplete="current-password" />
            </label>
          )}
          <label className="field">
            <span>{account === null ? t.signIn.passwordLabel : t.settings.accountNewPassword}</span>
            <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />
            <small>{t.signIn.passwordHint}</small>
          </label>
          <label className="field">
            <span>{t.signIn.repeatLabel}</span>
            <input type="password" value={repeat} onChange={(event) => setRepeat(event.target.value)} autoComplete="new-password" aria-invalid={mismatch} />
            {mismatch && <small className="field-problem" role="alert">{t.signIn.repeatMismatch}</small>}
          </label>
          <div className="row-actions">
            {account !== null && (
              <button type="button" className="btn btn-quiet" onClick={() => setSigningOut(true)}>{t.settings.accountSignOutAll}</button>
            )}
            <SubmitButton busy={busy} disabled={!ready}>{t.common.save}</SubmitButton>
          </div>
        </form>
      )}
      {signingOut && (
        <ConfirmDialog
          title={t.settings.accountSignOutAll}
          message={t.settings.accountSignOutAllMessage}
          confirmLabel={t.settings.accountSignOutAll}
          onClose={() => setSigningOut(false)}
          onConfirm={() => run(() => api.signOut(true), t.settings.accountSignedOutAll)}
        />
      )}
    </section>
  );
}

/**
 * Why a pasted text cannot be an ngrok authtoken, or null. The same rules as the service's:
 * the dashboard's list of authtokens shows and copies the id of a credential (cr_...), which
 * is what gets pasted most often in place of the token.
 */
function tokenProblem(value: string, t: Messages): string | null {
  if (value === '') {
    return null;
  }
  if (!/^[A-Za-z0-9_]+$/.test(value)) {
    return t.settings.tokenBadCharacters;
  }
  const id = /^([a-z]{2,8})_[A-Za-z0-9]{27}$/.exec(value);
  if (id === null) {
    return null;
  }
  return id[1] === 'cr' ? t.settings.tokenIsCredentialId : id[1] === 'ak' ? t.settings.tokenIsApiKeyId : t.settings.tokenIsResourceId;
}

/** Optional remote access to the console via an on-demand ngrok component. */
function RemoteAccess() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const remote = data.remote_access;
  const [open, setOpen] = useState(false);
  const [authtoken, setAuthtoken] = useState('');
  const [domain, setDomain] = useState(remote.domain ?? '');
  const [busy, track] = useBusy();
  const installed = remote.component === 'installed';
  const ready = installed && remote.has_authtoken;
  const problem = tokenProblem(authtoken.trim(), t);
  // ngrok's own answer to a token of the wrong shape does not say what to do about it.
  const malformed = remote.state === 'error' && (remote.detail ?? '').includes('ERR_NGROK_105');
  const summary = remote.enabled
    ? remote.state === 'online'
      ? remote.domain_fallback
        ? t.settings.remoteOnlineFallback(remote.default_domain, remote.detail ?? t.common.unknown)
        : t.settings.remoteOnline
      : malformed
        ? t.settings.remoteTokenMalformed
        : remote.state === 'error'
          ? t.settings.remoteError(remote.detail ?? t.common.unknown)
          : t.settings.remoteConnecting
    : !installed
      ? t.settings.remoteMissing
      : !remote.has_authtoken
        ? t.settings.remoteNeedToken
        : t.settings.remoteOff;
  const compTone = COMPONENT_TONE[remote.component] ?? 'muted';
  const compLabel = t.settings.component[remote.component] ?? t.settings.component.missing;
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="globe" size={18} />
        <div>
          <strong>{t.settings.remoteTitle}</strong>
          <p className="wrap">
            {summary}
            {remote.enabled && remote.state === 'online' && remote.public_url !== null && <a href={remote.public_url} target="_blank" rel="noreferrer noopener">{remote.public_url}</a>}
          </p>
        </div>
        {remote.enabled && remote.state === 'online' && remote.public_url !== null && <CopyButton text={remote.public_url} label={t.settings.copyUrl} />}
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.remoteSettingsAria} />
        <Switch
          checked={remote.enabled}
          label={t.settings.remoteSwitchAria}
          disabled={!ready && !remote.enabled}
          onChange={(next) => run(() => api.setRemoteAccess({ enabled: next }), next ? t.settings.remoteOnToast : t.settings.remoteOffToast)}
        />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (problem !== null) {
              return;
            }
            void track(run(() => api.setRemoteAccess({ authtoken: authtoken.trim() === '' ? undefined : authtoken.trim(), domain: domain.trim() }), t.settings.remoteSaved)).then((saved) => saved !== undefined && setAuthtoken(''));
          }}
        >
          <p className="muted small">{t.settings.remoteWarning}</p>
          <div className="hook-state">
            <span>{t.settings.componentLabel}</span>
            <Pill tone={compTone}>{compLabel}</Pill>
            {!installed && (
              <ActionButton className="btn btn-sm" disabled={remote.component === 'installing'} onAction={() => run(() => api.installRemoteComponent(), t.settings.installStarted)}>
                {remote.component === 'failed' ? t.settings.reinstallBtn : t.settings.installBtn}
              </ActionButton>
            )}
          </div>
          {!installed && <p className="muted small">{t.settings.installHint(remote.component_detail)}</p>}
          <label className="field">
            <span>{t.settings.tokenLabel}</span>
            <input type="password" value={authtoken} onChange={(event) => setAuthtoken(event.target.value)} placeholder={remote.has_authtoken ? t.settings.tokenPlaceholderSaved : t.settings.tokenPlaceholderNew} spellCheck={false} autoComplete="off" aria-invalid={problem !== null} />
            {problem !== null ? <small className="field-problem" role="alert">{problem}</small> : <small>{t.settings.tokenHint}</small>}
          </label>
          <label className="field">
            <span>{t.settings.domainLabel}</span>
            <input value={domain} onChange={(event) => setDomain(event.target.value)} placeholder={t.settings.domainPlaceholder(remote.default_domain)} spellCheck={false} autoComplete="off" />
            <small>{t.settings.domainHint}</small>
          </label>
          <div className="row-actions">
            <SubmitButton busy={busy} disabled={problem !== null || (authtoken.trim() === '' && !remote.has_authtoken)}>{t.common.save}</SubmitButton>
          </div>
        </form>
      )}
    </section>
  );
}

interface Route {
  key: string;
  name: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
  label: string;
  detail: string;
  attention: boolean;
}

function wakeFailureHint(detail: string | null, t: Messages): string {
  const code = /HTTP (\d+)/.exec(detail ?? '')?.[1];
  if (code === '401' || code === '403') return t.settings.wakeHint401;
  if (code === '404' || code === '410') return t.settings.wakeHint404;
  if (code === '429') return t.settings.wakeHint429;
  if (code !== undefined && code.startsWith('5')) return t.settings.wakeHint5xx;
  if (code !== undefined) return t.settings.wakeHintCode(code);
  return t.settings.wakeHintNetwork(detail ?? t.common.unknown);
}

function idleRoute(provider: string, hook: ClientHook, dispatchClients: string[], watching: boolean, t: Messages): string {
  if (provider === 'anthropic') {
    return watching ? t.settings.idleClaudeWatching : t.settings.idleClaudeStandby;
  }
  if (provider === 'openai') {
    if (!dispatchClients.includes('codex')) return t.settings.idleCodexNoCli;
    if (!hook.knows_conversation) return t.settings.idleCodexNoConv;
    return t.settings.idleCodexQueue;
  }
  return dispatchClients.includes('antigravity') ? t.settings.idleAntigravityCli : t.settings.idleAntigravity;
}

/** Diagnostic view of all active ingress/egress routes and hook states. */
function Routes() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const now = Date.now();
  const age = (iso: string | null) => (iso === null ? Number.POSITIVE_INFINITY : now - new Date(iso).getTime());
  const routes: Route[] = [];
  for (const session of data.sessions.filter((entry) => entry.status === 'active')) {
    const agent = data.agents.find((entry) => entry.agent_id === session.agent_id);
    const who = `${agent?.display_name ?? session.agent_id} · ${session.label}`;
    const keepsBridge = session.self_enrolled && agent?.provider !== 'xai';
    const silent = keepsBridge && session.bridge_tools === null;
    const fewer = session.bridge_tools !== null && session.bridge_tools !== data.tool_count;
    const behind = keepsBridge && session.bridge_tools !== null && (session.bridge_contract ?? 1) !== data.tool_contract;
    // A relaying bridge always calls the current tools; its client only has to list them
    // again, which it is told to do. Nothing for the operator to act on.
    const catching = session.bridge_relay && !silent && (fewer || behind);
    const stale = !catching && (silent || fewer || behind);
    routes.push({
      key: `${session.session_id}-in`,
      name: t.settings.routeAccess(who),
      tone: session.last_seen_at === null ? 'muted' : stale ? 'warn' : 'ok',
      label: session.last_seen_at === null ? t.settings.stNever : stale ? t.settings.stRestart : catching ? t.settings.stCatching : t.settings.stOk,
      attention: session.last_seen_at !== null && stale,
      detail:
        session.last_seen_at === null
          ? t.settings.detailNever
          : catching
            ? t.settings.detailCatching
            : fewer
            ? `${t.settings.detailFewerTools(session.bridge_tools!, data.tool_count)}${t.settings.restartHint}`
            : silent
              ? `${t.settings.detailOldBridge(formatTime(session.last_seen_at, t.dateLocale))}${t.settings.restartHint}`
              : behind
                ? `${t.settings.detailOldContract}${t.settings.restartHint}`
                : t.settings.detailLastCall(formatTime(session.last_seen_at, t.dateLocale)),
    });
    if (session.host_seen_at !== null) {
      const listening = age(session.host_seen_at) < 60_000;
      routes.push({
        key: `${session.session_id}-host`,
        name: t.settings.routeBotHost(who),
        tone: listening ? 'ok' : 'muted',
        label: listening ? t.settings.stListening : t.settings.stNotListening,
        attention: false,
        detail: t.settings.detailHostSeen(formatTime(session.host_seen_at, t.dateLocale), listening),
      });
    }
    const provider = agent?.provider ?? '';
    if (t.settings.hookFirstStep[provider] !== undefined) {
      const ran = data.client_hooks.find((entry) => entry.session_id === session.session_id);
      const name = t.settings.routeDelivery(who);
      if (ran === undefined) {
        routes.push({ key: `${session.session_id}-hook`, name, tone: 'muted', label: t.settings.stNotSeen, detail: t.settings.hookFirstStep[provider], attention: true });
      } else {
        const watching = age(ran.watch_seen_at) < 90_000;
        const failed = ran.last_urgent !== null && ran.last_urgent.status === 'failed';
        const last =
          ran.last_delivery === null
            ? t.settings.deliveryLastNone
            : t.settings.deliveryLastSome(ran.last_delivery.messages, t.settings.deliveryRoute[ran.last_delivery.route] ?? ran.last_delivery.route, formatTime(ran.last_delivery.at, t.dateLocale));
        const urgent = !session.urgent_dispatch
          ? t.settings.deliveryUrgentOff
          : failed
            ? t.settings.deliveryUrgentFailed(formatTime(ran.last_urgent!.at, t.dateLocale), ran.last_urgent!.detail ?? t.common.unknown)
            : idleRoute(provider, ran, data.dispatch_clients, watching, t);
        // A client that has used up its quota can take no turn, however it is reached.
        const quota = data.client_limits?.[CLIENT_OF_PROVIDER[provider] ?? ''];
        if (quota !== undefined) {
          routes.push({ key: `${session.session_id}-hook`, name, tone: 'danger', label: t.settings.stNoQuota, attention: true, detail: t.settings.quotaUntil(formatTime(quota.until, t.dateLocale), quota.detail) });
          continue;
        }
        routes.push({
          key: `${session.session_id}-hook`,
          name,
          tone: failed && session.urgent_dispatch ? 'danger' : 'ok',
          label: failed && session.urgent_dispatch ? t.settings.stIdleFailed : watching ? t.settings.stWatching : t.settings.stOk,
          attention: failed && session.urgent_dispatch,
          detail: t.settings.deliverySummary(formatTime(ran.seen_at, t.dateLocale), t.settings.hookEvent[ran.event] ?? ran.event, ran.runs, last, urgent),
        });
      }
    }
    const hook = data.wake_hooks.find((entry) => entry.session_id === session.session_id);
    if (hook !== undefined) {
      const waiting = data.bot_requests.filter((entry) => entry.host.session_id === session.session_id && (entry.status === 'queued' || entry.status === 'taken')).length;
      const silentWake = hook.last_status === 'ok' && waiting > 0 && age(hook.last_ok_at) > 180_000 && (session.host_seen_at === null || session.host_seen_at < (hook.last_ok_at ?? ''));
      const route: Omit<Route, 'key' | 'name'> = !hook.enabled
        ? { tone: 'muted', label: t.settings.stDisabled, detail: t.settings.wakeDisabled, attention: false }
        : hook.last_attempt_at === null
          ? { tone: 'muted', label: t.settings.stUnused, detail: t.settings.wakeUnused, attention: false }
          : hook.last_status === 'failed'
            ? { tone: 'danger', label: t.settings.stFailed, detail: t.settings.wakeFailed(formatTime(hook.last_attempt_at, t.dateLocale), wakeFailureHint(hook.last_detail, t)), attention: true }
            : silentWake
              ? { tone: 'warn', label: t.settings.stSilent, detail: t.settings.wakeSilent(formatTime(hook.last_ok_at ?? hook.last_attempt_at, t.dateLocale), waiting), attention: true }
              : { tone: 'ok', label: t.settings.stOk, detail: t.settings.wakeOk(formatTime(hook.last_attempt_at, t.dateLocale), hook.last_status === 'sending', hook.include_text), attention: false };
      routes.push({ ...route, key: `${session.session_id}-wake`, name: t.settings.routeWake(who) });
    } else if (agent?.provider === 'xai') {
      routes.push({
        key: `${session.session_id}-wake`,
        name: t.settings.routeWake(who),
        tone: 'warn',
        label: t.settings.stUnset,
        detail: t.settings.wakeUnset,
        attention: true,
      });
    }
  }
  const remote = data.remote_access;
  if (remote.enabled || remote.component !== 'missing') {
    const tone: Route['tone'] = !remote.enabled ? 'muted' : remote.state === 'online' ? 'ok' : remote.state === 'error' ? 'danger' : 'warn';
    routes.push({
      key: 'remote',
      name: t.settings.routeRemote,
      tone,
      label: !remote.enabled ? t.settings.stOff : remote.state === 'online' ? t.settings.stOk : remote.state === 'error' ? t.settings.stFailed : t.settings.stConnecting,
      detail: !remote.enabled ? t.settings.remoteDetailOff : remote.state === 'error' ? remote.detail ?? t.common.unknown : remote.public_url ?? '',
      attention: tone === 'danger' || tone === 'warn',
    });
  }
  const broken = routes.filter((route) => route.tone === 'danger' || route.tone === 'warn').length;
  const attention = routes.filter((route) => route.attention);
  const shown = open ? routes : attention;
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="pulse" size={18} />
        <div>
          <strong>{t.settings.routesTitle}</strong>
          <p>
            {routes.length === 0 ? t.settings.routesEmpty : broken === 0 ? t.settings.routesAllOk(routes.length) : t.settings.routesWithIssues(routes.length, broken)}
            {data.settings.alerts_enabled ? t.settings.alertsOnDesc : t.settings.alertsOffDesc}
          </p>
        </div>
        {routes.length > attention.length && <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.allRoutesAria} />}
        <Switch
          checked={data.settings.alerts_enabled}
          label={t.settings.alertsSwitchAria}
          onChange={(next) => run(() => api.setAlerts(next), next ? t.settings.alertsOnToast : t.settings.alertsOffToast)}
        />
      </div>
      {shown.length > 0 && (
        <ul className="routes">
          {shown.map((route) => (
            <li key={route.key} className="route">
              <span>{route.name}</span>
              <Pill tone={route.tone}>{route.label}</Pill>
              <span className="route-detail">{route.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Grok Bot deep-link target configuration. */
function GrokBot() {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const stored = data.settings.grok_bot_id;
  const [open, setOpen] = useState(false);
  const [botId, setBotId] = useState(stored);
  const [busy, track] = useBusy();
  return (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="send" size={18} />
        <div>
          <strong>{t.settings.grokBotTitle}</strong>
          <p>
            {stored === '' ? (
              t.settings.grokBotSummaryMain
            ) : (
              <>
                {t.settings.grokBotSummaryCustomPrefix}
                <span className="mono">{stored}</span>
                {t.settings.grokBotSummaryCustomSuffix}
              </>
            )}
          </p>
        </div>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.settings.grokBotSettingsAria} />
      </div>
      {open && (
        <form
          className="hook-form"
          onSubmit={(event) => {
            event.preventDefault();
            void track(run(() => api.setGrokBotId(botId.trim()), t.settings.grokBotSaved));
          }}
        >
          <p className="muted small">{t.settings.grokBotIntro}</p>
          <label className="field">
            <span>{t.settings.grokBotIdLabel}</span>
            <input value={botId} onChange={(event) => setBotId(event.target.value)} placeholder={t.settings.grokBotIdPlaceholder} spellCheck={false} autoComplete="off" />
            <small>{t.settings.grokBotIdHint}</small>
          </label>
          <div className="row-actions">
            <SubmitButton busy={busy} disabled={!/^[A-Za-z0-9_-]*$/.test(botId.trim())}>{t.common.save}</SubmitButton>
          </div>
        </form>
      )}
    </section>
  );
}

export function SettingsView() {
  const { data, requestRestart } = useConsole();
  const { t } = useI18n();
  return (
    <main className="page sheet">
      <div className="page-inner">
        <header className="page-head">
          <div>
            <h1>{t.settings.title}</h1>
            <p>{t.settings.subtitle}</p>
          </div>
        </header>
        <div className="settings-list">
          <LanguageSetting />
          <Account />
          <Identities />
          <SharedRules />
          <Roles />
          <Routes />
          <FloodControl />
          <Tidying />
          <GrokBot />
          <ColabPlayground />
          <ThunderSetup />
          <CodeSources />
          <Companions />
          <Traffic />
          <RemoteAccess />
          <section className="setting">
            <Icon name="restart" size={18} />
            <div>
              <strong>{t.settings.serviceTitle}</strong>
              <p>{t.settings.serviceSummary(data.service.version ?? t.common.unknown, data.schema_version)}</p>
            </div>
            <button type="button" className="btn" onClick={requestRestart}>{t.settings.restartBtn}</button>
          </section>
        </div>
      </div>
    </main>
  );
}
