// Everything that is set up once for the SJTU supercomputer, in one place: the platforms in use,
// accounts and logins, the ways to Google Drive, billing and the most that AGORA may hand in.
// The Cloud page shows what comes of it.
import { useEffect, useState, type FormEvent } from 'react';
import type { HpcAccountInput, HpcDriveCheck, HpcLimits, HpcPlace, HpcPlatform, HpcState, HpcUploadRelay, HpcUploadRelayInput } from './api';
import { ConfirmDialog, Dialog, useConsole } from './App';
import { useCached } from './cached';
import { CodeSources } from './CodeSources';
import { ActionButton, Icon, MoreButton, Pill, Segmented, SubmitButton, Switch, formatTime, useBusy } from './format';
import { HELD, LOGIN_TONE, UNDER_WAY, useChange, yuan } from './HpcShared';
import { useI18n } from './i18n';
import { AmountField, FieldRow, Group, Row } from './SettingParts';

const EVERY = [0, 5, 10, 15, 30, 60];
// CPU seconds per 10 minutes that AGORA may take on a login node.
const LOGIN_CPU = [15, 30, 60, 120, 300];

interface Part {
  state: HpcState;
  /** Takes the answer of a change as the new state. */
  onState: (next: HpcState) => void;
}

/** Calls for the platform's account page, which the operator signs in to by hand. */
function usePortal(onState: (next: HpcState) => void) {
  const { api, data } = useConsole();
  const change = useChange(onState);
  return (what: 'login' | 'forget' | 'read') => change(() => api.hpc(data.service.mcp_url!, 'POST', `portal/${what}`));
}

/** The account the page is signed in with by itself. The password goes to the gateway only, which keeps it encrypted. */
function PortalDialog({ state, onState, onClose }: { state: HpcState; onState: (next: HpcState) => void; onClose: () => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const old = state.portal.auto;
  const [user, setUser] = useState(old?.user ?? state.accounts[0]?.id ?? '');
  const [password, setPassword] = useState('');
  const [busy, track] = useBusy();
  // The login of the platform is the one of its page: entered there, it need not be entered twice.
  const saved = state.accounts.some((one) => one.id === user && one.password_saved);
  const kept = old !== null && old.user === user && !old.held;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void track(change(() => api.hpc(data.service.mcp_url!, 'POST', 'portal/account', { user, password }), t.hpc.portalAutoSaved)).then((next) => { if (next !== undefined) onClose(); });
  };
  return (
    <Dialog title={t.hpc.portalAuto} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <div className="field-row">
          <label className="field"><span>{t.hpc.user}</span><input className="mono" spellCheck={false} autoComplete="off" value={user} onChange={(event) => setUser(event.target.value.trim())} /></label>
          <label className="field"><span>{t.hpc.password}</span><input type="password" autoFocus autoComplete="new-password" spellCheck={false} maxLength={512} value={password} placeholder={kept ? t.hpc.passwordSaved : saved ? t.hpc.portalAutoSame : ''} onChange={(event) => setPassword(event.target.value)} /></label>
        </div>
        <div className="field"><small>{t.hpc.portalAutoHint}</small></div>
        <div className="form-actions">
          {old !== null && <button type="button" className="btn btn-quiet" onClick={() => void track(change(() => api.hpc(data.service.mcp_url!, 'POST', 'portal/account-forget'))).then((next) => { if (next !== undefined) onClose(); })}>{t.hpc.portalAutoOff}</button>}
          <button type="button" className="btn btn-quiet" onClick={onClose}>{t.common.cancel}</button>
          <SubmitButton busy={busy} disabled={user === '' || (password === '' && !saved && !kept)}>{state.portal.state === 'ok' ? t.common.save : t.hpc.portalAutoGo}</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

// The window to choose a file opens on the computer the service runs on.
const HERE = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);

/** A file on this computer: chosen in the system's own window, or its path typed. */
function PathField({ label, what, value, placeholder, onChange }: { label: string; what: 'key' | 'certificate'; value: string; placeholder: string; onChange: (path: string) => void }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const pick = () => run(() => api.hpc<{ path: string | null }>(data.service.mcp_url!, 'POST', 'pick', { what, title: label, at: value })).then((next) => { if (next?.path) onChange(next.path); });
  return (
    <div className="field">
      <span>{label}</span>
      <div className="path-field">
        <input className="mono" spellCheck={false} aria-label={label} title={value} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
        {HERE && <ActionButton className="btn" onAction={pick}>{t.hpc.pick}</ActionButton>}
      </div>
    </div>
  );
}

/** Enters an account, or changes how it logs in. Nothing secret is asked for. */
function AccountDialog({ state, id, onState, onClose }: { state: HpcState; id: string | null; onState: (next: HpcState) => void; onClose: () => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const old = state.accounts.find((one) => one.id === id);
  const [given, setGiven] = useState<HpcAccountInput>({ user: old?.id ?? '', label: old !== undefined && old.label !== old.id ? old.label : '', via: old?.via ?? 'password', password: '', key_file: old?.key_file ?? '', cert_file: old?.cert_file ?? '', clusters: { ...(old?.clusters ?? { pi: true, siyuan: true }) } });
  const [busy, track] = useBusy();
  const set = (part: Partial<HpcAccountInput>) => setGiven((value) => ({ ...value, ...part }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void track(change(() => api.hpc(data.service.mcp_url!, 'POST', 'accounts', given), t.hpc.accountSaved)).then((next) => { if (next !== undefined) onClose(); });
  };
  return (
    <Dialog title={old === undefined ? t.hpc.addAccount : t.hpc.editAccount(old.label)} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <div className="field-row">
          <label className="field"><span>{t.hpc.user}</span><input className="mono" autoFocus={old === undefined} spellCheck={false} autoComplete="off" value={given.user} disabled={old !== undefined} onChange={(event) => set({ user: event.target.value.trim() })} /></label>
          <label className="field"><span>{t.hpc.label}</span><input value={given.label} placeholder={t.hpc.optional} onChange={(event) => set({ label: event.target.value })} /></label>
        </div>
        <div className="field">
          <span>{t.hpc.via}</span>
          <Segmented options={[{ id: 'password', label: t.hpc.viaPassword }, { id: 'tabby', label: t.hpc.viaTabby }, { id: 'certificate', label: t.hpc.viaCertificate }]} value={given.via} onChange={(via) => set({ via })} label={t.hpc.via} />
          <small>{given.via === 'password' ? t.hpc.viaPasswordHint : given.via === 'tabby' ? t.hpc.viaTabbyHint : t.hpc.viaCertificateHint(`${state.keys_folder}\\${given.user || '…'}`)}</small>
        </div>
        {given.via === 'password' && (
          <label className="field"><span>{t.hpc.password}</span><input type="password" autoComplete="new-password" spellCheck={false} maxLength={512} value={given.password} placeholder={old?.password_saved === true ? t.hpc.passwordSaved : t.hpc.passwordPlaceholder} onChange={(event) => set({ password: event.target.value })} /></label>
        )}
        {given.via === 'certificate' && (
          <>
            <PathField label={t.hpc.keyFile} what="key" value={given.key_file} placeholder="C:\Users\…\.ssh\id_ed25519" onChange={(key_file) => set({ key_file, ...(given.cert_file === `${given.key_file}-cert.pub` ? { cert_file: '' } : {}) })} />
            <PathField label={t.hpc.certFile} what="certificate" value={given.cert_file} placeholder={t.hpc.certBeside} onChange={(cert_file) => set({ cert_file })} />
          </>
        )}
        <div className="field">
          <span>{t.hpc.platforms}</span>
          <div className="hpc-checks">
            {state.platforms.map((one) => (
              <label key={one.name}>
                <span className="check">
                  <input type="checkbox" checked={given.clusters[one.name] !== false} onChange={(event) => set({ clusters: { ...given.clusters, [one.name]: event.target.checked } })} />
                  <span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
                </span>
                {one.title}
              </label>
            ))}
          </div>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>{t.common.cancel}</button>
          <SubmitButton busy={busy} disabled={given.user === '' || (given.via === 'password' && given.password === '' && old?.password_saved !== true) || (given.via === 'certificate' && given.key_file.trim() === '') || !Object.values(given.clusters).some(Boolean)}>{t.common.save}</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

const checkText = (t: ReturnType<typeof useI18n>['t'], check: HpcDriveCheck | null) => (check === null ? t.hpc.driveCheckNone
  : check.works && check.uploads === 'text' ? t.hpc.driveCheckText(formatTime(check.at, t.dateLocale))
  : check.works ? t.hpc.driveCheckOk(formatTime(check.at, t.dateLocale), t.hpc.reach[check.way] ?? check.way)
  : [t.hpc.driveCheckFailed[check.step ?? 'mount'], check.detail ?? (check.step === 'way' ? t.hpc.reach[check.way] : null), formatTime(check.at, t.dateLocale)].filter(Boolean).join(' · '));

/** The switches beside the limits. All but the mount test hold for both platforms. */

/** What the last check of the upload server found, in a line. */
function relayText(t: ReturnType<typeof useI18n>['t'], relay: HpcUploadRelay | null, place: HpcPlace | undefined) {
  if (relay === null) return t.hpc.upHint;
  const { status } = relay;
  const said = t.hpc.upState[status.state] ?? status.state;
  if (status.state === 'checking' && place !== undefined) return `${relay.host} · ${t.hpc.upAllow}`;
  if (status.state !== 'ok') return [relay.host, said, status.detail].filter(Boolean).join(' · ');
  const probe = place === undefined ? undefined : status.hpc_probes[place.place];
  return [
    relay.host, said, relay.mode === 'always' ? t.hpc.upAlways : t.hpc.upFallback,
    probe === undefined ? null : probe.ok ? t.hpc.upSpeed(probe.mb_per_sec ?? 0) : probe.why === 'late' ? t.hpc.upLate : t.hpc.upNoSource(probe.detail ?? ''),
    status.tunnel_ok === false ? t.hpc.upNoTunnel : null,
  ].filter(Boolean).join(' · ');
}

/** The login of the upload server. Passwords go to the gateway only, which keeps them encrypted. */
function RelayDialog({ state, onState, onClose }: { state: HpcState; onState: (next: HpcState) => void; onClose: () => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const old = state.settings.upload_relay;
  const [given, setGiven] = useState<HpcUploadRelayInput>({ host: old?.host ?? '', port: old?.port ?? 22, user: old?.user ?? 'root', via: old?.via ?? 'key', key_file: old?.key_file ?? '', password: '', passphrase: '', mode: old?.mode ?? 'always', transfers: old?.transfers ?? 4, chunk_mb: old?.chunk_mb ?? 32 });
  const [removing, setRemoving] = useState(false);
  const [busy, track] = useBusy();
  const set = (part: Partial<HpcUploadRelayInput>) => setGiven((value) => ({ ...value, ...part }));
  // A saved password belongs to the server it was entered for.
  const kept = old !== null && old.host === given.host && old.port === given.port && old.user === given.user;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const { password, passphrase, key_file, ...rest } = given;
    const body = { ...rest, ...(given.via === 'key' ? { key_file, ...(passphrase !== '' ? { passphrase } : {}) } : password !== '' ? { password } : {}) };
    void track(change(() => api.hpc(data.service.mcp_url!, 'POST', 'relay', body), t.hpc.upSaved)).then((next) => { if (next !== undefined) onClose(); });
  };
  if (removing) return <ConfirmDialog title={t.hpc.upRemoveTitle} message={t.hpc.upRemoveMessage} confirmLabel={t.hpc.upRemove} onClose={() => setRemoving(false)} onConfirm={() => change(() => api.hpc(data.service.mcp_url!, 'POST', 'relay/remove', {})).then((next) => { if (next !== undefined) onClose(); })} />;
  return (
    <Dialog title={t.hpc.up} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <div className="field-row">
          <label className="field"><span>{t.hpc.upHost}</span><input className="mono" autoFocus={old === null} spellCheck={false} autoComplete="off" value={given.host} placeholder="203.0.113.10" onChange={(event) => set({ host: event.target.value.trim() })} /></label>
          <label className="field"><span>{t.hpc.upPort}</span><input className="mono" type="number" min={1} max={65535} value={given.port || ''} onChange={(event) => set({ port: Number(event.target.value) })} /></label>
          <label className="field"><span>{t.hpc.upUser}</span><input className="mono" spellCheck={false} autoComplete="off" value={given.user} onChange={(event) => set({ user: event.target.value.trim() })} /></label>
        </div>
        <div className="field">
          <span>{t.hpc.via}</span>
          <Segmented options={[{ id: 'key', label: t.hpc.upViaKey }, { id: 'password', label: t.hpc.upViaPassword }]} value={given.via} onChange={(via) => set({ via })} label={t.hpc.via} />
        </div>
        {given.via === 'password' ? (
          <label className="field"><span>{t.hpc.upPassword}</span><input type="password" autoComplete="new-password" spellCheck={false} maxLength={512} value={given.password} placeholder={kept && old.password_saved ? t.hpc.passwordSaved : ''} onChange={(event) => set({ password: event.target.value })} /></label>
        ) : (
          <>
            <PathField label={t.hpc.keyFile} what="key" value={given.key_file} placeholder="C:\Users\…\.ssh\id_ed25519" onChange={(key_file) => set({ key_file })} />
            <label className="field"><span>{t.hpc.upPassphrase}</span><input type="password" autoComplete="new-password" spellCheck={false} maxLength={512} value={given.passphrase} placeholder={old?.passphrase_saved === true ? t.hpc.passwordSaved : t.hpc.optional} onChange={(event) => set({ passphrase: event.target.value })} /></label>
          </>
        )}
        <div className="field">
          <span>{t.hpc.upMode}</span>
          <Segmented options={[{ id: 'always', label: t.hpc.upAlways }, { id: 'fallback', label: t.hpc.upFallback }]} value={given.mode} onChange={(mode) => set({ mode })} label={t.hpc.upMode} />
          <small>{given.mode === 'always' ? t.hpc.upAlwaysHint : t.hpc.upFallbackHint}</small>
        </div>
        <details className="closed">
          <summary>{t.hpc.upMore}</summary>
          <div className="field-row">
            <label className="field"><span>{t.hpc.upTransfers}</span><input type="number" min={1} max={8} value={given.transfers || ''} onChange={(event) => set({ transfers: Number(event.target.value) })} /></label>
            <label className="field"><span>{t.hpc.upChunk}</span>
              <select value={given.chunk_mb} onChange={(event) => set({ chunk_mb: Number(event.target.value) })}>{[8, 16, 32, 64, 128].map((mb) => <option key={mb} value={mb}>{mb} MB</option>)}</select>
            </label>
          </div>
        </details>
        {state.accounts.some((one) => one.via === 'password') && <div className="field"><small>{t.hpc.upPasswordNote}</small></div>}
        {state.accounts.some((one) => one.via === 'tabby') && <div className="field"><small>{t.hpc.upTabbyNote}</small></div>}
        <div className="form-actions">
          {old !== null && <button type="button" className="btn btn-quiet" onClick={() => setRemoving(true)}>{t.hpc.upRemove}</button>}
          <button type="button" className="btn btn-quiet" onClick={onClose}>{t.common.cancel}</button>
          <SubmitButton busy={busy} disabled={given.host === '' || given.user === '' || !(given.port >= 1 && given.port <= 65535) || !(given.transfers >= 1 && given.transfers <= 8) || (given.via === 'password' ? given.password === '' && !(kept && old.password_saved) : given.key_file.trim() === '')}>{t.common.save}</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

/** Which platforms are in use, who may use them, and how often they are read. */
function Platforms({ state, onState }: Part) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const mcpUrl = data.service.mcp_url!;
  const set = (body: object) => change(() => api.hpc(mcpUrl, 'POST', 'settings', body), t.thunder.settingsSaved);
  return (
    <Group title={t.hpc.groupPlatforms} hint={t.hpc.groupPlatformsHint}>
      {state.platforms.map((platform) => (
        <Row key={platform.name} title={platform.title} note={!platform.enabled ? t.hpc.platformOff : platform.accounts.length === 0 ? t.hpc.noAccount : platform.accounts.length === 1 ? t.hpc.worksAs(platform.accounts[0].label) : t.hpc.defaultAccountHint}>
          {platform.enabled && platform.accounts.length > 1 && (
            <select className="hpc-every" aria-label={t.hpc.defaultAccount(platform.title)} value={platform.account ?? ''} onChange={(event) => void set({ platforms: { [platform.name]: { account: event.target.value === '' ? null : event.target.value } } })}>
              <option value="">{t.hpc.firstLoggedIn}</option>
              {platform.accounts.map((one) => <option key={one.id} value={one.id}>{one.label}</option>)}
            </select>
          )}
          <Switch checked={platform.enabled} label={`${t.hpc.enabled} ${platform.title}`} onChange={(next) => set({ platforms: { [platform.name]: { enabled: next } } })} />
        </Row>
      ))}
      <Row title={t.hpc.sessions} note={t.hpc.sessionsHint}>
        <Switch checked={data.settings.hpc_sessions !== false} label={t.hpc.sessions} onChange={(next) => run(() => api.setHpcSessions(next), next ? t.hpc.sessionsOn : t.hpc.sessionsOff)} />
      </Row>
      <Row title={t.hpc.best} note={t.hpc.bestHint}>
        <Switch checked={state.settings.prefer_best} label={t.hpc.best} onChange={(next) => set({ prefer_best: next })} />
      </Row>
      <Row title={t.hpc.autoRead} note={t.hpc.autoReadHint}>
        <select className="hpc-every" aria-label={t.hpc.autoRead} value={state.settings.refresh_minutes} onChange={(event) => void set({ refresh_minutes: Number(event.target.value) })}>
          {[...new Set([...EVERY, state.settings.refresh_minutes])].sort((a, b) => a - b).map((minutes) => <option key={minutes} value={minutes}>{t.hpc.autoReadEvery(minutes)}</option>)}
        </select>
      </Row>
      <Row title={t.hpc.loginCpu} note={t.hpc.loginCpuHint(state.settings.login_cpu_used ?? 0)}>
        <select className="hpc-every" aria-label={t.hpc.loginCpu} value={state.settings.login_cpu_budget} onChange={(event) => void set({ login_cpu_budget: Number(event.target.value) })}>
          {[...new Set([...LOGIN_CPU, state.settings.login_cpu_budget])].sort((a, b) => a - b).map((seconds) => <option key={seconds} value={seconds}>{t.hpc.loginCpuEvery(seconds)}</option>)}
        </select>
      </Row>
    </Group>
  );
}

/** The accounts, each with how its login stands on every platform, and the Tabby plugin that lends logins. */
function AccountsPart({ state, onState }: Part) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const mcpUrl = data.service.mcp_url!;
  // An id; null for a new account, undefined closed.
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);
  const [trusting, setTrusting] = useState<HpcPlace | null>(null);
  const [unplugging, setUnplugging] = useState(false);
  const { tabby } = state;
  const plugin = !tabby.found ? 'absent' : !tabby.installed ? 'none' : !tabby.current ? 'old' : tabby.answers ? 'ok' : 'restart';
  return (
    <Group title={t.hpc.groupAccounts} hint={t.hpc.groupAccountsHint} tools={<button type="button" className="btn btn-sm" onClick={() => setEditing(null)}><Icon name="plus" size={14} />{t.hpc.addAccount}</button>}>
      {state.accounts.length === 0 && <p className="setting-group-empty">{t.hpc.begin}</p>}
      {state.accounts.map((account) => {
        const places = state.platforms.filter((one) => one.enabled).flatMap((platform) => platform.accounts.filter((one) => one.id === account.id).map((place) => ({ platform, place })));
        const changed = places.find(({ place }) => place.login.state === 'host_key');
        const wrong = changed ?? places.find(({ place }) => HELD.has(place.login.state)) ?? places.find(({ place }) => place.login.state !== 'ok');
        const waits = places.some(({ place }) => UNDER_WAY.has(place.login.state));
        // One after the other: each can be a login that has to be approved.
        const checkAll = async () => {
          let next: HpcState | undefined;
          for (const { place } of places) next = await api.hpc(mcpUrl, 'POST', 'check', { place: place.place });
          return next ?? api.hpcState(mcpUrl);
        };
        return (
          <Row
            key={account.id}
            title={<>{account.label}{account.label !== account.id && <span className="tag mono">{account.id}</span>}</>}
            note={[account.via === 'password' ? t.hpc.byPassword : account.via === 'tabby' ? t.hpc.byTabby : t.hpc.byCertificate, account.certificate.valid_to !== undefined ? t.hpc.certUntil(formatTime(account.certificate.valid_to, t.dateLocale)) : null, wrong !== undefined ? t.hpc.loginHelp[wrong.place.login.state] : null].filter(Boolean).join(' · ')}
            marks={places.length > 0 && <div className="setting-line-marks">{places.map(({ platform, place }) => <span key={place.place}>{platform.title}<Pill tone={LOGIN_TONE[place.login.state] ?? 'danger'}>{t.hpc.login[place.login.state] ?? place.login.state}</Pill></span>)}</div>}
          >
            {changed !== undefined ? <button type="button" className="btn btn-sm" onClick={() => setTrusting(changed.place)}>{t.hpc.forgetHost}</button>
              : places.length > 0 && <ActionButton className={`btn btn-sm ${wrong === undefined ? 'btn-quiet' : ''}`} disabled={waits} onAction={() => change(checkAll)}>{t.hpc.check}</ActionButton>}
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => setEditing(account.id)}>{t.hpc.edit}</button>
            <button type="button" className="btn btn-quiet btn-sm cloud-row-danger" onClick={() => setRemoving(account)}>{t.hpc.remove}</button>
          </Row>
        );
      })}
      <Row title={t.hpc.tabby} note={t.hpc.plugin[plugin]}>
        {plugin === 'none' || plugin === 'old' ? <ActionButton className="btn btn-sm" onAction={() => change(() => api.hpc(mcpUrl, 'POST', 'tabby/install'), t.hpc.installed)}>{plugin === 'old' ? t.hpc.updatePlugin : t.hpc.install}</ActionButton>
          : plugin === 'absent' ? null : <button type="button" className="btn btn-quiet btn-sm" onClick={() => setUnplugging(true)}>{t.hpc.remove}</button>}
      </Row>
      {editing !== undefined && <AccountDialog state={state} id={editing} onState={onState} onClose={() => setEditing(undefined)} />}
      {removing !== null && <ConfirmDialog title={t.hpc.removeTitle(removing.label)} message={t.hpc.removeMessage} confirmLabel={t.hpc.remove} onClose={() => setRemoving(null)} onConfirm={() => change(() => api.hpc(mcpUrl, 'POST', `accounts/${encodeURIComponent(removing.id)}/remove`))} />}
      {trusting !== null && <ConfirmDialog title={t.hpc.upTrustTitle} message={t.hpc.loginHelp.host_key} confirmLabel={t.hpc.forgetHost} onClose={() => setTrusting(null)} onConfirm={() => change(() => api.hpc(mcpUrl, 'POST', 'forget-host', { place: trusting.place }))} />}
      {unplugging && <ConfirmDialog title={t.hpc.removePluginTitle} message={t.hpc.removePluginMessage} confirmLabel={t.hpc.remove} onClose={() => setUnplugging(false)} onConfirm={() => change(() => api.hpc(mcpUrl, 'POST', 'tabby/remove'))} />}
    </Group>
  );
}

/** The ways between the cluster and Google Drive, and whether a mount works. */
function DrivePart({ state, onState }: Part) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const mcpUrl = data.service.mcp_url!;
  const [asking, setAsking] = useState<'opened' | 'server' | 'server-key' | null>(null);
  const relay = state.settings.upload_relay;
  const set = (body: object) => change(() => api.hpc(mcpUrl, 'POST', 'settings', body), t.thunder.settingsSaved);
  // Tried out with the account that work goes to.
  const tried = state.platforms.filter((one) => one.enabled).map((platform) => {
    const usable = platform.accounts.filter((one) => one.login.state === 'ok');
    return { platform, place: usable.find((one) => one.id === platform.used_by_default) ?? usable[0] };
  });
  const place = tried.find((one) => one.place !== undefined)?.place;
  return (
    <Group title={t.hpc.groupDrive} hint={t.hpc.groupDriveHint}>
      <Row title={t.hpc.opened} note={state.settings.drive_closing ? t.hpc.openedClosing : t.hpc.openedHint}>
        <Switch checked={state.settings.drive_opened} label={t.hpc.opened} onChange={(next) => (next ? setAsking('opened') : set({ drive_opened: false }))} />
      </Row>
      <Row title={t.hpc.up} note={relayText(t, relay, place)}>
        {relay !== null && relay.status.state === 'host_key' && <button type="button" className="btn btn-sm" onClick={() => setAsking('server-key')}>{t.hpc.upTrust}</button>}
        {relay !== null && relay.status.state !== 'host_key' && <ActionButton className="btn btn-quiet btn-sm" disabled={relay.status.state === 'checking'} onAction={() => change(() => api.hpc(mcpUrl, 'POST', 'relay/check', place === undefined ? {} : { place: place.place }))}>{t.hpc.upCheck}</ActionButton>}
        <button type="button" className={relay === null ? 'btn btn-sm' : 'btn btn-quiet btn-sm'} onClick={() => setAsking('server')}>{relay === null ? t.hpc.upAdd : t.hpc.upEdit}</button>
        {relay !== null && <Switch checked={relay.enabled} label={t.hpc.up} onChange={(next) => change(() => api.hpc(mcpUrl, 'POST', 'relay/toggle', { enabled: next }))} />}
      </Row>
      <Row title={t.hpc.relay} note={t.hpc.relayHint}>
        <Switch checked={state.settings.relay_here} label={t.hpc.relay} onChange={(next) => set({ relay_here: next })} />
      </Row>
      {tried.map(({ platform, place: one }) => (
        <Row key={platform.name} title={t.hpc.driveCheckOf(platform.title)} note={one === undefined ? t.hpc.driveCheckLogin : checkText(t, one.drive_check)}>
          <ActionButton className="btn btn-quiet btn-sm" disabled={one === undefined} onAction={() => change(async () => {
            await api.hpc(mcpUrl, 'POST', 'drive-check', { place: one!.place });
            return api.hpcState(mcpUrl);
          })}>{t.hpc.upCheck}</ActionButton>
        </Row>
      ))}
      {asking === 'opened' && <ConfirmDialog title={t.hpc.openedTitle} message={t.hpc.openedMessage} confirmLabel={t.hpc.openedDo} onClose={() => setAsking(null)} onConfirm={() => set({ drive_opened: true })} />}
      {asking === 'server' && <RelayDialog state={state} onState={onState} onClose={() => setAsking(null)} />}
      {asking === 'server-key' && <ConfirmDialog title={t.hpc.upTrustTitle} message={t.hpc.upTrustMessage} confirmLabel={t.hpc.upTrust} onClose={() => setAsking(null)} onConfirm={() => change(() => api.hpc(mcpUrl, 'POST', 'relay/forget-host', {}))} />}
    </Group>
  );
}

/** Prices by queue: the operator's own come before those of the account page. */
function Prices({ platform, onState }: { platform: HpcPlatform; onState: (next: HpcState) => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const save = (queue: string, text: string, old: number | null) => {
    const value = text.trim() === '' ? null : Number(text);
    if (value === old || (value !== null && !Number.isFinite(value))) return;
    void change(() => api.hpc(data.service.mcp_url!, 'POST', 'settings', { prices: { [`${platform.name}/${queue}`]: value } }), t.thunder.settingsSaved);
  };
  return (
    <div className="hpc-prices">
      <h3>{platform.title}</h3>
      <ul>
        {platform.queues.map((queue) => {
          const gpu = queue.gpus > 0;
          return (
            <li key={queue.queue}>
              <span className="mono">{queue.queue}</span>
              <label className={`hpc-price ${queue.price === null ? 'is-empty' : ''}`} title={gpu ? t.hpc.priceGpu : t.hpc.priceCpu}>
                <span aria-hidden="true">¥</span>
                <input key={`${queue.price}-${queue.price_entered}`} type="number" min="0" step="0.001" defaultValue={queue.price_entered ? queue.price ?? '' : ''} placeholder={queue.price === null ? t.hpc.price : String(queue.price)} aria-label={`${queue.queue} ${gpu ? t.hpc.priceGpu : t.hpc.priceCpu}`} onBlur={(event) => save(queue.queue, event.target.value, queue.price_entered ? queue.price : null)} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
                <span>{gpu ? t.hpc.perGpuHour : t.hpc.perCoreHour}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Balance and prices: read from the platform's account page, or entered. */
function Billing({ state, onState }: Part) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const portal = usePortal(onState);
  const [asking, setAsking] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [entering, setEntering] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const page = state.portal;
  const said = page.allow ? t.hpc.portalAllow : page.state === 'signing_in' ? t.hpc.portalSigningIn : page.state === 'ok' && page.read !== null ? t.hpc.portalOk(formatTime(page.read.at, t.dateLocale), page.read.status) : page.state === 'signed_out' ? t.hpc.portalSignedOut : t.hpc.portalNone;
  const platforms = state.platforms.filter((one) => one.enabled);
  // Accounts that are billed together have one balance.
  const bills = new Map<string, HpcPlace[]>();
  for (const place of platforms.flatMap((one) => one.accounts)) {
    const key = place.assoc?.account ?? place.id;
    bills.set(key, [...(bills.get(key) ?? []), place]);
  }
  const unpriced = platforms.flatMap((one) => one.queues).filter((one) => one.price === null).length;
  return (
    <Group title={t.hpc.groupBilling} hint={t.hpc.groupBillingHint}>
      <Row title={t.hpc.portal} note={page.problem !== null && page.state !== 'ok' ? page.problem : said}>
        {page.state === 'ok' ? <ActionButton className="btn btn-quiet btn-sm" disabled={page.reading} onAction={() => portal('read')}>{page.reading ? t.hpc.reading : t.hpc.readNow}</ActionButton>
          : <ActionButton className="btn btn-sm" title={t.hpc.portalHint} disabled={page.state === 'signing_in'} onAction={() => portal('login')}>{t.hpc.portalSignIn}</ActionButton>}
        {page.state !== 'none' && page.state !== 'signing_in' && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setAsking(true)}>{t.hpc.portalForget}</button>}
      </Row>
      <Row title={t.hpc.portalAuto} note={page.auto === null ? t.hpc.portalAutoNone : page.auto.said !== null ? t.hpc.portalAutoFailed(page.auto.user, page.auto.said) : t.hpc.portalAutoOn(page.auto.user)}>
        <button type="button" className={page.auto === null ? 'btn btn-sm' : 'btn btn-quiet btn-sm'} onClick={() => setAutomatic(true)}>{page.auto === null ? t.hpc.portalAutoSet : t.hpc.edit}</button>
      </Row>
      {automatic && <PortalDialog state={state} onState={onState} onClose={() => setAutomatic(false)} />}
      {[...bills].map(([key, places]) => {
        const { balance } = places[0];
        const names = [...new Set(places.map((one) => one.label))].join(', ');
        return (
          <Row key={key} title={t.hpc.balanceOf(names)} note={entering === key ? t.cloud.balanceKeys : balance === null ? t.hpc.balanceNone : balance.from === 'page' ? (balance.settled_until ? `${t.hpc.balanceSettled(yuan(balance.entered_yuan), balance.settled_until)} · ${t.hpc.balanceSettledHint(yuan(balance.since_yuan ?? 0))}` : t.hpc.balanceFromPage(formatTime(balance.entered_at, t.dateLocale))) : t.cloud.balanceEnteredAt(yuan(balance.entered_yuan), formatTime(balance.entered_at, t.dateLocale))}>
            {entering === key ? <AmountField sign="¥" was={balance?.estimate_yuan ?? null} label={t.hpc.balanceField} onClose={() => setEntering(null)} save={(yuan) => change(() => api.hpc(data.service.mcp_url!, 'PUT', 'balance', { place: places[0].place, yuan }), t.cloud.balanceSaved)} /> : (
              <>
                {balance !== null && <span className="hpc-amount">{yuan(Math.max(0, balance.estimate_yuan))}</span>}
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => setEntering(key)}>{balance === null ? t.cloud.balanceEnter : t.hpc.balanceUpdate}</button>
              </>
            )}
          </Row>
        );
      })}
      {platforms.length > 0 && (
        <Row title={t.hpc.prices} note={unpriced > 0 ? t.hpc.pricesMissing(unpriced) : t.hpc.pricesHint} below={open && <div className="setting-line-more">{platforms.map((platform) => <Prices key={platform.name} platform={platform} onState={onState} />)}</div>}>
          <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.hpc.prices} />
        </Row>
      )}
      {asking && <ConfirmDialog title={t.hpc.portalForgetTitle} message={t.hpc.portalForgetMessage} confirmLabel={t.hpc.portalForget} onClose={() => setAsking(false)} onConfirm={() => portal('forget')} />}
    </Group>
  );
}

/** What AGORA hands in at most on one platform, over all its accounts. Empty: no limit. */
function LimitsForm({ platform, onState }: { platform: HpcPlatform; onState: (next: HpcState) => void }) {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const change = useChange(onState);
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [hours, setHours] = useState<string | null>(null);
  const touched = Object.keys(limits).length > 0 || hours !== null;
  const save = () => change(() => api.hpc(data.service.mcp_url!, 'POST', 'settings', {
    platforms: { [platform.name]: { limits: Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value.trim() === '' ? null : Number(value)])), ...(hours !== null ? { default_hours: hours.trim() === '' ? null : Number(hours) } : {}) } },
  }), t.thunder.settingsSaved).then((next) => {
    if (next === undefined) return;
    setLimits({});
    setHours(null);
  });
  const field = (key: keyof HpcLimits) => (
    <label className="field" key={key}>
      <span>{t.hpc.limit[key]}</span>
      <input type="number" min="0" placeholder={t.thunder.unlimited} value={limits[key] ?? platform.limits[key] ?? ''} onChange={(event) => setLimits({ ...limits, [key]: event.target.value })} />
    </label>
  );
  return (
    <div className="hpc-limits">
      <FieldRow title={t.hpc.limitsNow}>
        {(['max_jobs', 'max_cpus', 'max_gpus'] as const).map(field)}
      </FieldRow>
      <FieldRow title={t.hpc.limitsJob}>
        {field('max_hours')}
        <label className="field">
          <span>{t.hpc.defaultHours}</span>
          <input type="number" min="0.1" step="0.5" placeholder={t.hpc.defaultHoursFull} title={t.hpc.defaultHoursTitle} value={hours ?? platform.default_hours ?? ''} onChange={(event) => setHours(event.target.value)} />
        </label>
      </FieldRow>
      <FieldRow title={t.hpc.limitsMonth}>
        {(['month_core_hours', 'month_gpu_hours', 'month_yuan'] as const).map(field)}
      </FieldRow>
      <div className="setting-line hpc-limits-save"><ActionButton className="btn btn-primary" disabled={!touched || (hours !== null && hours.trim() !== '' && !(Number(hours) > 0))} onAction={save}>{t.common.save}</ActionButton></div>
    </div>
  );
}

function LimitsPart({ state, onState }: Part) {
  const { t } = useI18n();
  const [name, setName] = useState<HpcPlatform['name']>('pi');
  const platforms = state.platforms.filter((one) => one.enabled);
  const platform = platforms.find((one) => one.name === name) ?? platforms[0];
  if (platform === undefined) return null;
  return (
    <Group title={t.hpc.groupLimits} hint={t.hpc.groupLimitsHint} tools={platforms.length > 1 && <Segmented size="sm" label={t.hpc.platforms} options={platforms.map((one) => ({ id: one.name, label: one.title }))} value={platform.name} onChange={setName} />}>
      <LimitsForm key={platform.name} platform={platform} onState={onState} />
    </Group>
  );
}

export function HpcSettings() {
  const { api, data } = useConsole();
  const { t } = useI18n();
  const mcpUrl = data.service.mcp_url;
  const { value: state, failed, refresh, put } = useCached<HpcState>(mcpUrl === undefined ? undefined : `hpc:${mcpUrl}`, mcpUrl === undefined ? undefined : () => api.hpcState(mcpUrl));
  const underWay = state !== null && (state.portal.state === 'signing_in' || state.portal.reading || state.settings.drive_closing || state.settings.upload_relay?.status.state === 'checking' || state.platforms.some((platform) => platform.accounts.some((one) => UNDER_WAY.has(one.login.state))));
  useEffect(() => {
    if (!underWay) return undefined;
    const timer = window.setInterval(() => void refresh().catch(() => undefined), 3000);
    return () => window.clearInterval(timer);
  }, [underWay, refresh]);
  if (state === null) return <p className="cloud-empty">{mcpUrl === undefined || failed ? t.hpc.failed : t.cloud.reading}</p>;
  return (
    <div className="setting-groups">
      <Platforms state={state} onState={put} />
      <AccountsPart state={state} onState={put} />
      <DrivePart state={state} onState={put} />
      <CodeSources hint={t.hpc.codeHint} />
      <Billing state={state} onState={put} />
      <LimitsPart state={state} onState={put} />
    </div>
  );
}
