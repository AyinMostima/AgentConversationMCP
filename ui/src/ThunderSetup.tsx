// Thunder Compute setup: the API token and the Google Drive credential, entered once.
// The gateway keeps them in <dataDir>/thunder and answers with states and names only.
// A settings entry: one row saying whether it is ready, the rows to enter things behind "...".
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import type { ThunderSetupState } from './api';
import { ConfirmDialog, useConsole } from './App';
import { ActionButton, Icon, MoreButton, Pill, SubmitButton, formatTime, useBusy } from './format';
import { useI18n } from './i18n';

type Editing = 'token' | 'drive' | null;

const TOKEN_TONE: Record<string, string> = { ok: 'ok', missing: 'warn', unchecked: 'muted', invalid: 'danger', unreachable: 'warn' };
const DRIVE_TONE: Record<string, string> = { ok: 'ok', none: 'muted', client: 'warn', unchecked: 'muted', reauthorise: 'danger', unreachable: 'warn' };

export function ThunderSetup({ onChange }: { onChange?: () => void } = {}) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const s = t.thunderSetup;
  const mcpUrl = data.service.mcp_url;
  // The gateway is on another port: reachable from the machine the service runs on only.
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const [state, setState] = useState<ThunderSetupState | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [removing, setRemoving] = useState<Editing>(null);
  const [more, setMore] = useState(false);
  // The entry itself: closed, it is one row.
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState('');
  const [busy, track] = useBusy();
  const file = useRef<HTMLInputElement>(null);

  const read = useCallback(() => {
    if (!local || mcpUrl === undefined) {
      return;
    }
    api.thunderSetup(mcpUrl).then((next) => {
      setState(next);
      setFailed(false);
    }, () => setFailed(true));
  }, [api, local, mcpUrl]);

  useEffect(read, [read]);
  // Read again while the page is in view: the gateway checks anew in the background when its
  // last check is old, so instance counts and Drive state follow what happens elsewhere.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        read();
      }
    }, 15000);
    return () => window.clearInterval(timer);
  }, [read]);
  // While the consent is pending, look again every two seconds: it ends in the browser. After
  // it, until the new remote has been checked.
  const waiting = state?.authorising?.state === 'waiting';
  const settling = state?.authorising?.state === 'done' && state.drive.state === 'unchecked';
  useEffect(() => {
    if (!waiting && !settling) {
      return undefined;
    }
    const timer = window.setInterval(read, 2000);
    return () => window.clearInterval(timer);
  }, [waiting, settling, read]);

  // The row every state shares; what cannot be set up here says why in its summary line.
  const entry = (summary: ReactNode, tools?: ReactNode, body?: ReactNode) => (
    <section className="setting setting-stack">
      <div className="setting-row">
        <Icon name="terminal" size={18} />
        <div>
          <strong>{s.title}</strong>
          <p>{summary}</p>
        </div>
        {tools}
      </div>
      {body}
    </section>
  );
  if (!local || mcpUrl === undefined) {
    return entry(s.localOnly);
  }
  if (state === null) {
    return entry(failed ? s.unavailable : t.settings.colabChecking);
  }

  const act = (action: string, body?: object, success?: string) => run(() => api.thunderSetup(mcpUrl, action, body), success).then((next) => {
    if (next !== undefined) {
      setState(next);
      onChange?.();
    }
    return next;
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = text;
    void track(act(editing === 'token' ? 'token' : 'drive', editing === 'token' ? { token: value } : { text: value }, s.saved)).then((next) => {
      if (next !== undefined) {
        setText('');
        setEditing(null);
      }
    });
  };
  const pick = (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    if (chosen !== undefined) {
      void chosen.text().then(setText);
    }
    event.target.value = '';
  };
  const open = (which: Editing) => {
    setText('');
    setEditing(editing === which ? null : which);
  };

  const { token, drive, tools, authorising } = state;
  const tokenFacts = [token.state === 'ok' && token.instances != null ? s.instances(token.instances) : null, token.state !== 'ok' && token.detail ? token.detail : null, token.checked_at ? formatTime(token.checked_at, t.dateLocale) : null].filter(Boolean).join(' · ');
  const driveFacts = [
    drive.state === 'ok' && drive.remote !== null && drive.folders != null ? s.driveFolders(drive.remote, drive.folders) : drive.remote,
    drive.state === 'ok' && state.work_folder && drive.work_folder != null ? (drive.work_folder ? s.workFolderFound(state.work_folder) : s.workFolderMissing(state.work_folder)) : null,
    drive.state !== 'ok' && drive.detail ? drive.detail : null,
  ].filter(Boolean).join(' · ');
  const canAuthorise = drive.client && drive.client_kind !== 'web' && tools.rclone.found;
  const toolLine = (['rclone', 'tnr'] as const).map((name) => (tools[name].found ? `${name} ${tools[name].version ?? ''}`.trim() : s.toolMissing(name))).join(' · ');
  // Beside the pill: the instance count once the token is valid, and where Drive stands.
  const brief = [token.state === 'ok' && token.instances != null ? s.instances(token.instances) : null, `${s.driveLabel} ${s.driveState[drive.state] ?? drive.state}`].filter(Boolean).join(' · ');

  return entry(
    <><Pill tone={state.ready ? 'ok' : 'warn'}>{state.ready ? s.ready : s.needsToken}</Pill><span className="setting-brief">{brief}</span></>,
    <>
      <MoreButton open={expanded} onToggle={() => setExpanded((value) => !value)} label={s.title} />
      {/* Nothing entered yet: the one next step, which opens the entry on the token field. */}
      {token.state === 'missing' && !(expanded && editing === 'token') && (
        <button type="button" className="btn" onClick={() => { setExpanded(true); setText(''); setEditing('token'); }}>{s.enter}</button>
      )}
    </>,
    <>
      {expanded && (
      <div className="setting-body">
        <ul className="thunder-setup">
          <li className={`thunder-setup-item${editing === 'token' ? ' is-open' : ''}`}>
            <div className="thunder-setup-line">
              <span className="thunder-setup-name">{s.tokenLabel}</span>
              <span className="thunder-setup-state">
                <Pill tone={TOKEN_TONE[token.state] ?? 'muted'}>{s.tokenState[token.state] ?? token.state}</Pill>
                {tokenFacts !== '' && <span className="thunder-setup-facts">{tokenFacts}</span>}
              </span>
              <span className="thunder-setup-actions">
                {/* A missing item gets the filled button: the next step, without the ink of a primary. */}
                <button type="button" className={`btn btn-sm ${token.state === 'missing' ? '' : 'btn-quiet'} ${editing === 'token' ? 'is-open' : ''}`} aria-expanded={editing === 'token'} onClick={() => open('token')}>{token.state === 'missing' ? s.enter : s.replace}</button>
                {token.state !== 'missing' && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRemoving('token')}>{s.remove}</button>}
              </span>
            </div>
            {editing === 'token' && (
              <form className="thunder-setup-form" onSubmit={submit}>
                <input type="password" className="mono" autoComplete="off" spellCheck={false} autoFocus placeholder={s.tokenPlaceholder} value={text} onChange={(event) => setText(event.target.value)} />
                <p className="thunder-setup-hint">{s.tokenHint}</p>
                <div className="thunder-setup-foot">
                  <SubmitButton busy={busy} disabled={text.trim() === ''}>{t.common.save}</SubmitButton>
                  <button type="button" className="btn btn-quiet" onClick={() => setEditing(null)}>{t.common.cancel}</button>
                </div>
              </form>
            )}
          </li>
          <li className={`thunder-setup-item${editing === 'drive' ? ' is-open' : ''}`}>
            <div className="thunder-setup-line">
              <span className="thunder-setup-name">{s.driveLabel}</span>
              <span className="thunder-setup-state">
                <Pill tone={DRIVE_TONE[drive.state] ?? 'muted'}>{s.driveState[drive.state] ?? drive.state}</Pill>
                {driveFacts !== '' && <span className="thunder-setup-facts">{driveFacts}</span>}
              </span>
              <span className="thunder-setup-actions">
                {drive.client && !waiting && (drive.state === 'client' || drive.state === 'reauthorise') && (
                  <ActionButton className="btn btn-primary btn-sm" disabled={!canAuthorise} onAction={() => act('drive/authorise')}>{drive.state === 'client' ? (state.auto_consent ? s.authoriseAuto : s.authorise) : s.reauthorise}</ActionButton>
                )}
                <button type="button" className={`btn btn-sm ${drive.state === 'none' ? '' : 'btn-quiet'} ${editing === 'drive' ? 'is-open' : ''}`} aria-expanded={editing === 'drive'} onClick={() => open('drive')}>{drive.state === 'none' ? s.enter : s.replace}</button>
                {drive.state !== 'none' && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRemoving('drive')}>{s.remove}</button>}
              </span>
            </div>
            {waiting && authorising !== null && (
              <p className="thunder-setup-note">
                <span className="thunder-setup-pulse" aria-hidden="true" />
                <span>{authorising.step === 'needs_user' ? s.authNeedsUser(authorising.result ?? '') : authorising.mode === 'auto' ? s.authorisingAuto : s.authorising}</span>
                {authorising.url !== null && (authorising.mode !== 'auto' || authorising.step === 'needs_user') && <a href={authorising.url} target="_blank" rel="noreferrer">{s.authLink}</a>}
                <ActionButton className="btn btn-quiet btn-sm" onAction={() => act('drive/authorise/cancel')}>{t.common.cancel}</ActionButton>
              </p>
            )}
            {authorising?.state === 'failed' && <p className="thunder-setup-note is-warn">{s.authFailed(authorising.detail ?? '')}</p>}
            {drive.client_kind === 'web' && <p className="thunder-setup-note is-warn">{s.webClient}</p>}
            {drive.elsewhere && <p className="thunder-setup-note is-warn">{s.elsewhere}</p>}
            {editing === 'drive' && (
              <form className="thunder-setup-form" onSubmit={submit}>
                <textarea className="mono" rows={5} spellCheck={false} autoFocus placeholder={s.drivePlaceholder} value={text} onChange={(event) => setText(event.target.value)} />
                <p className="thunder-setup-hint">{s.driveHint}</p>
                <div className="thunder-setup-foot">
                  <SubmitButton busy={busy} disabled={text.trim() === ''}>{t.common.save}</SubmitButton>
                  <button type="button" className="btn btn-quiet" onClick={() => file.current?.click()}>{s.pickFile}</button>
                  <button type="button" className="btn btn-quiet" onClick={() => setEditing(null)}>{t.common.cancel}</button>
                  <input ref={file} type="file" accept=".conf,.json,.txt" hidden onChange={pick} />
                </div>
              </form>
            )}
          </li>
          <li className={`thunder-setup-item${more ? ' is-open' : ''}`}>
            <div className="thunder-setup-line">
              <span className="thunder-setup-name">{s.toolsLabel}</span>
              <span className="thunder-setup-state"><span className="thunder-setup-facts mono">{toolLine}</span></span>
              <span className="thunder-setup-actions">
                <MoreButton open={more} onToggle={() => setMore((value) => !value)} label={s.toolsLabel} />
              </span>
            </div>
            {more && (
              <ul className="thunder-setup-paths">
                {(['rclone', 'tnr'] as const).map((name) => <li key={name} className="mono">{tools[name].path ?? s.toolMissing(name)}</li>)}
              </ul>
            )}
          </li>
        </ul>
        <p className="muted small setting-body-note">{s.where(state.dir)} {s.use}</p>
        <div className="row-actions setting-body-actions">
          <ActionButton className="btn btn-quiet" onAction={() => act('check', undefined, s.checked)}>{s.check}</ActionButton>
        </div>
      </div>
      )}
      {removing !== null && (
        <ConfirmDialog
          title={removing === 'token' ? s.removeTokenTitle : s.removeDriveTitle}
          message={removing === 'token' ? s.removeTokenMsg : s.removeDriveMsg}
          confirmLabel={s.remove}
          onClose={() => setRemoving(null)}
          onConfirm={() => act(removing === 'token' ? 'token/remove' : 'drive/remove', undefined, s.removed)}
        />
      )}
    </>,
  );
}
