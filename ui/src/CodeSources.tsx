// Code sources: git repositories connected under a name, and what the version ledger holds
// for each (the commit each project or paper is pinned to, how far behind, its runs).
// Sessions record versions with the code_version tool; here the operator connects, configures
// and removes. Every change is written down; branches are never deleted from here.
// A group of the settings: one line with the count, the repositories behind "...".
import { useState, type FormEvent, type ReactNode } from 'react';
import { useCached } from './cached';
import type { CodeCleanup, CodeSourceSummary, GithubTokenState } from './api';
import { ConfirmDialog, useConsole } from './App';
import { ActionButton, Icon, MoreButton, Pill, SubmitButton, formatTime, useBusy } from './format';
import { useI18n } from './i18n';
import { Group, Row } from './SettingParts';

const EMPTY = { name: '', url: '', ref: '', note: '' };

// owner/repo out of an address, for the line; the full address is in the title.
const shortUrl = (url: string) => url.replace(/^https:\/\/[^/]+\//, '').replace(/\.git$/, '');

/** The same sources for every platform: `hint` says what they mean where they are shown. */
export function CodeSources({ hint }: { hint?: string }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const s = t.codeSources;
  const mcpUrl = data.service.mcp_url;
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  // The last answer stays across page switches; read again each minute or after an action.
  const cached = useCached<{ sources: CodeSourceSummary[]; github_token?: GithubTokenState }>(
    local && mcpUrl !== undefined ? `code:${mcpUrl}` : undefined,
    local && mcpUrl !== undefined ? () => api.codeSources(mcpUrl) : undefined,
  );
  const sources = cached.value?.sources ?? null;
  const failed = cached.failed;
  const github = cached.value?.github_token ?? null;
  const put = cached.put;
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [cleanup, setCleanup] = useState<CodeCleanup | null>(null);
  const [configuring, setConfiguring] = useState<string | null>(null);
  const [config, setConfig] = useState({ url: '', ref: '', note: '', required: false, scopes: '', stale: '30', gb: '1' });
  const [busy, track] = useBusy();
  // The entry itself: closed, it is one row.
  const [expanded, setExpanded] = useState(false);
  // The shared GitHub token: its state only; what is typed is cleared once saved.
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenText, setTokenText] = useState('');


  // The row every state shares; what cannot be managed here says why in its summary line.
  const entry = (summary: ReactNode, tools?: ReactNode, body?: ReactNode) => (
    <Group id="code" title={s.title} hint={hint ?? s.hint}>
      <Row title={s.repositories} note={summary} below={body}>{tools}</Row>
    </Group>
  );
  if (!local || mcpUrl === undefined) {
    return entry(s.localOnly);
  }
  if (sources === null) {
    return entry(failed ? s.unavailable : t.settings.colabChecking);
  }

  const act = (action: 'add' | 'remove' | 'configure', body: object, success: string) => run(() => api.codeSources(mcpUrl, action, body), success).then((next) => {
    if (next !== undefined) {
      put(next);
    }
    return next;
  });
  const tokenAct = (action: 'save' | 'check' | 'remove', success: string) => run(() => api.githubToken(mcpUrl, action, action === 'save' ? tokenText.trim() : undefined), success).then((next) => {
    if (next !== undefined) {
      put({ sources: sources ?? [], github_token: next });
      if (action === 'save') {
        setTokenText('');
        setTokenOpen(false);
      }
    }
    return next;
  });
  const tokenLine = (state: GithubTokenState) => {
    if (state.state === 'missing') {
      return s.tokenMissing;
    }
    if (state.state !== 'ok') {
      return state.state === 'invalid' ? s.tokenInvalid : state.state === 'unreachable' ? s.tokenUnreachable : s.tokenUnchecked;
    }
    const writable = (state.repos ?? []).filter((repo) => repo.writable === true).map((repo) => repo.source);
    const readable = (state.repos ?? []).filter((repo) => repo.readable && repo.writable !== true).map((repo) => repo.source);
    const unreadable = (state.repos ?? []).filter((repo) => !repo.readable).map((repo) => repo.source);
    return [
      state.account ? s.tokenAccount(state.account) : null,
      state.scopes !== undefined ? s.tokenScopes(state.scopes.length > 0 ? state.scopes.join(', ') : '-') : null,
      writable.length > 0 ? s.tokenWrites(writable.join(', ')) : null,
      readable.length > 0 ? s.tokenReads(readable.join(', ')) : null,
      unreadable.length > 0 ? s.tokenCannotRead(unreadable.join(', ')) : null,
      state.expires_at ? s.tokenExpires(state.expires_at.slice(0, 10)) : s.tokenNoExpiry,
    ].filter(Boolean).join(' · ');
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = { name: form.name.trim().toLowerCase(), url: form.url.trim(), ...(form.ref.trim() && { ref: form.ref.trim() }), ...(form.note.trim() && { note: form.note.trim() }) };
    void track(act('add', body, s.connected)).then((next) => {
      if (next !== undefined) {
        setForm(EMPTY);
        setAdding(false);
      }
    });
  };
  // Opening a source reads what has gathered in it (fetched just now).
  const toggle = (source: CodeSourceSummary) => {
    if (open === source.source) {
      setOpen(null);
      return;
    }
    setOpen(source.source);
    setCleanup(null);
    api.codeCleanup(mcpUrl, source.source).then(setCleanup, () => setCleanup(null));
  };
  // The configuration form starts from what the source has now.
  const startConfig = (source: CodeSourceSummary) => {
    if (configuring === source.source) {
      setConfiguring(null);
      return;
    }
    setConfiguring(source.source);
    setConfig({ url: source.url, ref: source.ref, note: source.note ?? '', required: source.required === true, scopes: (source.required_scopes ?? []).join(', '), stale: String(source.stale_days), gb: String(source.clean_over_gb) });
  };
  const saveConfig = (event: FormEvent, name: string) => {
    event.preventDefault();
    const body = { name, url: config.url.trim(), ref: config.ref.trim(), note: config.note.trim(), required: config.required, scopes: config.required ? config.scopes : '', stale_days: config.stale.trim(), clean_over_gb: config.gb.trim() };
    void track(act('configure', body, s.configSaved)).then((next) => {
      if (next !== undefined) {
        setConfiguring(null);
        if (open === name) {
          api.codeCleanup(mcpUrl, name).then(setCleanup, () => undefined);
        }
      }
    });
  };
  const configField = (key: 'url' | 'ref' | 'note' | 'scopes' | 'stale' | 'gb') => ({ value: config[key], onChange: (event: { target: { value: string } }) => setConfig((now) => ({ ...now, [key]: event.target.value })) });
  const field = (key: keyof typeof EMPTY) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm((now) => ({ ...now, [key]: event.target.value })) });

  const required = sources.filter((source) => source.required === true).map((source) => source.source);

  return entry(
    sources.length === 0 ? s.empty : s.summary(sources.length, required.join(', ')),
    <>
      <MoreButton open={expanded} onToggle={() => setExpanded((value) => !value)} label={s.title} />
      {/* Opens the entry on the connect form. */}
      {!(expanded && adding) && <button type="button" className="btn btn-sm" onClick={() => { setExpanded(true); setAdding(true); }}>{s.connect}</button>}
    </>,
    <>
      {expanded && (
      <div className="setting-body">
        <ul className="thunder-setup code-sources">
          {/* The shared credential: an account row above the repositories, set off by a rule. */}
          <li className={`thunder-setup-item code-sources-account${tokenOpen ? ' is-open' : ''}`}>
            <div className="thunder-setup-line">
              <span className="thunder-setup-name" title={s.tokenTitle}><Icon name="key" size={14} /><span>{s.tokenTitle}</span></span>
              <span className="thunder-setup-state">
                {github === null || github.state === 'missing' ? <Pill tone="warn">{s.tokenMissingPill}</Pill>
                  : github.state === 'ok' ? <Pill tone={github.expiring ? 'warn' : 'ok'}>{github.expiring ? s.tokenExpiringPill : s.tokenOkPill}</Pill>
                  : <Pill tone="warn">{github.state === 'invalid' ? s.tokenInvalidPill : s.tokenUncheckedPill}</Pill>}
                {github !== null && <span className="thunder-setup-facts" title={tokenLine(github)}>{tokenLine(github)}</span>}
              </span>
              <span className="thunder-setup-actions">
                {github !== null && github.state !== 'missing' && <ActionButton className="btn btn-quiet btn-sm" onAction={() => tokenAct('check', s.tokenChecked)}>{s.recheck}</ActionButton>}
                <button type="button" className={`btn btn-sm ${github === null || github.state === 'missing' ? '' : 'btn-quiet'} ${tokenOpen ? 'is-open' : ''}`} aria-expanded={tokenOpen} onClick={() => setTokenOpen((value) => !value)}>{github === null || github.state === 'missing' ? s.tokenEnter : s.tokenReplace}</button>
                {github !== null && github.state !== 'missing' && <ActionButton className="btn btn-quiet btn-sm" onAction={() => tokenAct('remove', s.tokenRemoved)}>{s.remove}</ActionButton>}
              </span>
            </div>
            {tokenOpen && (
              <form className="thunder-setup-form code-sources-form" onSubmit={(event) => { event.preventDefault(); void track(tokenAct('save', s.tokenSaved)); }}>
                <label><span>{s.tokenTitle}</span><input className="mono" type="password" autoFocus autoComplete="off" spellCheck={false} placeholder="ghp_..." value={tokenText} onChange={(event) => setTokenText(event.target.value)} /></label>
                <p className="thunder-setup-hint">{s.tokenHint}</p>
                <div className="thunder-setup-foot">
                  <SubmitButton busy={busy} disabled={tokenText.trim() === ''}>{t.common.save}</SubmitButton>
                  <button type="button" className="btn btn-quiet" onClick={() => { setTokenOpen(false); setTokenText(''); }}>{t.common.cancel}</button>
                </div>
              </form>
            )}
          </li>
          {adding && (
            <li className="thunder-setup-item is-open">
              <form className="thunder-setup-form code-sources-form" onSubmit={submit}>
                <label><span>{s.nameLabel}</span><input className="mono" autoFocus spellCheck={false} placeholder={s.namePlaceholder} {...field('name')} /></label>
                <label><span>{s.urlLabel}</span><input className="mono" spellCheck={false} placeholder={s.urlPlaceholder} {...field('url')} /></label>
                <label><span>{s.refLabel}</span><input className="mono" spellCheck={false} placeholder={s.refPlaceholder} {...field('ref')} /></label>
                <label><span>{s.noteLabel}</span><input placeholder={s.notePlaceholder} {...field('note')} /></label>
                <p className="thunder-setup-hint">{s.connectHint}</p>
                <div className="thunder-setup-foot">
                  <SubmitButton busy={busy} disabled={form.name.trim() === '' || form.url.trim() === ''}>{s.connect}</SubmitButton>
                  <button type="button" className="btn btn-quiet" onClick={() => setAdding(false)}>{t.common.cancel}</button>
                </div>
              </form>
            </li>
          )}
          {sources.length === 0 && !adding && <li className="thunder-setup-item"><p className="muted small code-sources-empty">{s.empty}</p></li>}
          {sources.map((source) => {
            const isOpen = open === source.source;
            return (
              <li key={source.source} className={`thunder-setup-item${isOpen ? ' is-open' : ''}`}>
                <div className="thunder-setup-line">
                  <span className="thunder-setup-name" title={source.source}>{source.source}</span>
                  <span className="thunder-setup-state">
                    <span className="thunder-setup-facts mono" title={source.url}>{shortUrl(source.url)} · {source.ref}</span>
                    {source.required && <Pill tone="ok">{s.requiredPill}</Pill>}
                    {source.unreachable !== undefined ? <Pill tone="warn">{s.unreachable}</Pill> : source.head !== undefined && <span className="thunder-setup-facts">{s.head(source.head.commit.slice(0, 7), source.head.subject ?? '')}</span>}
                    <span className="thunder-setup-facts">{s.records(source.records)}</span>
                  </span>
                  <span className="thunder-setup-actions">
                    <button type="button" className={`btn btn-quiet btn-sm ${configuring === source.source ? 'is-open' : ''}`} aria-expanded={configuring === source.source} onClick={() => startConfig(source)}>{s.configure}</button>
                    <MoreButton open={isOpen} onToggle={() => toggle(source)} label={source.source} />
                    <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRemoving(source.source)}>{s.remove}</button>
                  </span>
                </div>
                {configuring === source.source && (
                  <form className="thunder-setup-form code-sources-form" onSubmit={(event) => saveConfig(event, source.source)}>
                    <label><span>{s.urlLabel}</span><input className="mono" spellCheck={false} {...configField('url')} /></label>
                    <label><span>{s.refLabel}</span><input className="mono" spellCheck={false} {...configField('ref')} /></label>
                    <label><span>{s.noteLabel}</span><input placeholder={s.notePlaceholder} {...configField('note')} /></label>
                    <label className="code-sources-check">
                      <span className="check">
                        <input type="checkbox" checked={config.required} onChange={(event) => setConfig((now) => ({ ...now, required: event.target.checked }))} />
                        <span className="check-box" aria-hidden="true"><Icon name="check" size={12} /></span>
                      </span>
                      <span>{s.requiredLabel}</span>
                    </label>
                    {config.required && <label><span>{s.requiredScopes}</span><input className="mono" spellCheck={false} placeholder={s.allProjects} {...configField('scopes')} /></label>}
                    <label><span>{s.staleDays}</span><input className="mono code-sources-days" inputMode="numeric" {...configField('stale')} /></label>
                    <label><span>{s.cleanOverGb}</span><input className="mono code-sources-days" inputMode="decimal" {...configField('gb')} /></label>
                    <p className="thunder-setup-hint">{s.configHint}</p>
                    <div className="thunder-setup-foot">
                      <SubmitButton busy={busy}>{t.common.save}</SubmitButton>
                      <button type="button" className="btn btn-quiet" onClick={() => setConfiguring(null)}>{t.common.cancel}</button>
                    </div>
                  </form>
                )}
                {isOpen && (
                  <div className="code-sources-detail">
                    {source.last_publish !== undefined && <p className="thunder-setup-hint">{s.lastPublish(source.last_publish.commit.slice(0, 7), source.last_publish.by)}</p>}
                    {source.scopes.length === 0 ? <p className="thunder-setup-hint">{s.noScopes}</p> : (
                      <ul className="code-sources-scopes">
                        {source.scopes.map((scope) => (
                          <li key={scope.scope}>
                            <span className="code-sources-scope" title={scope.scope}>{scope.scope}</span>
                            <span className="thunder-setup-facts">
                              {[
                                scope.pinned !== undefined ? s.pinned(scope.pinned.slice(0, 7)) : s.notPinned,
                                scope.behind_head !== undefined ? s.behind(scope.behind_head) : null,
                                s.runs(scope.runs),
                                scope.last_run?.run_id ? s.lastRun(scope.last_run.run_id) : null,
                              ].filter(Boolean).join(' · ')}
                            </span>
                            {scope.last_run_not_on_pin && <Pill tone="warn">{s.offPin}</Pill>}
                          </li>
                        ))}
                      </ul>
                    )}
                    {cleanup === null || cleanup.source !== source.source ? <p className="thunder-setup-hint">{s.cleanupReading}</p> : (
                      <div className="code-sources-cleanup">
                        <p className="code-sources-cleanup-line"><span>{s.branchesKept(cleanup.branches, cleanup.merged_total)}</span></p>
                        {cleanup.idle_total > 0 && (
                          <p className="code-sources-cleanup-line">
                            <span>{s.idleBranches(cleanup.idle_total, cleanup.stale_days)}</span>
                            <span className="thunder-setup-facts mono">{cleanup.idle.slice(0, 5).map((branch) => branch.name).join(' · ')}{cleanup.idle_total > 5 ? ' ...' : ''}</span>
                          </p>
                        )}
                        {cleanup.unused_pins.length > 0 && (
                          <p className="code-sources-cleanup-line">
                            <span>{s.unusedPins(cleanup.unused_pins.length, cleanup.stale_days)}</span>
                            <span className="thunder-setup-facts">{cleanup.unused_pins.slice(0, 5).map((pin) => pin.scope).join(' · ')}</span>
                          </p>
                        )}
                        <p className="code-sources-cleanup-line"><span>{s.removals(cleanup.removals, cleanup.removed_gb, cleanup.clean_over_gb)}</span></p>
                        <p className="code-sources-cleanup-line"><span>{s.commitsKept(cleanup.commits_kept)}</span></p>
                        <ActionButton className="btn btn-quiet btn-sm" onAction={() => api.codeCleanup(mcpUrl, source.source).then(setCleanup)}>{s.recheck}</ActionButton>
                      </div>
                    )}
                    {source.changes.length > 0 && (
                      <div className="code-sources-changes">
                        <p className="thunder-setup-hint">{s.changesTitle}</p>
                        <ul className="code-sources-scopes code-sources-trail">
                          {source.changes.map((change) => (
                            <li key={`${change.at}-${change.note}`}>
                              <span className="code-sources-scope code-sources-time">{formatTime(change.at, t.dateLocale)}</span>
                              <span className="thunder-setup-facts">{change.by ? `${change.by} · ` : ''}{change.note}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <p className="muted small setting-body-note">{s.note}</p>
      </div>
      )}
      {removing !== null && (
        <ConfirmDialog
          title={s.removeTitle(removing)}
          message={s.removeMsg}
          confirmLabel={s.remove}
          onClose={() => setRemoving(null)}
          onConfirm={() => act('remove', { name: removing }, s.removed)}
        />
      )}
    </>,
  );
}
