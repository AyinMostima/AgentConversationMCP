// Application shell: operator sign-in, shared console state (snapshot + SSE
// event stream with cursor resume), primary navigation, theme, and language.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, createAccount, createApi, followEvents, loginStatus, signInWithAccount, type Api, type Bootstrap, type EventRecord } from './api';
import { AgentsView } from './Agents';
import { EventsView } from './Events';
import { ManageView } from './Manage';
import { OverviewView } from './Overview';
import { RunningView } from './Running';
import { SettingsView, type SettingsTab } from './Settings';
import { PlacesView } from './Places';
import { StorageView } from './Storage';
import { CloudView } from './Cloud';
import { ActionButton, AvatarContext, Icon, Pill } from './format';
import { Guard } from './Guard';
import { useI18n, type Messages } from './i18n';
import { WorkspaceView } from './Workspace';

const TOKEN_KEY = 'acm.operatorToken';
// A login of the operator's account. Unlike the installation's credential it is kept
// across browser sessions: it ends by itself, and signing out ends it at the service.
const LOGIN_KEY = 'acm.operatorLogin';
const THEME_KEY = 'acm.theme';
const MAX_EVENTS = 500;
const TOAST_LIFE = { ok: 3200, danger: 7000 };

type Connection = 'connecting' | 'live' | 'reconnecting';
type Theme = 'system' | 'light' | 'dark';
// 'thunder' is the earlier name of the cloud view: still shown as it.
type View = 'workspace' | 'overview' | 'running' | 'cloud' | 'storage' | 'places' | 'thunder' | 'manage' | 'agents' | 'events' | 'settings';

interface Toast {
  id: number;
  tone: 'ok' | 'danger';
  text: string;
}

interface ConsoleState {
  api: Api;
  data: Bootstrap;
  events: EventRecord[];
  connection: Connection;
  refresh: () => Promise<void>;
  notify: (tone: Toast['tone'], text: string) => void;
  /** Runs an operator action, refreshes the snapshot, and reports the result. */
  run: <T>(action: () => Promise<T>, success?: string) => Promise<T | undefined>;
  /** Goes to the settings, to one of their tabs and there to one of its groups. */
  openSettings: (tab: SettingsTab, at?: string) => void;
  /** Opens the service restart confirmation dialog. */
  requestRestart: () => void;
  /** Goes on with another login of the account (after its password was changed). */
  adoptLogin: (token: string) => void;
}

const ConsoleContext = createContext<ConsoleState | null>(null);

export function useConsole(): ConsoleState {
  const state = useContext(ConsoleContext);
  if (state === null) {
    throw new Error('useConsole must be used inside the console');
  }
  return state;
}

/** Maps API error codes to localized operator messages. */
export function explain(error: unknown, t: Messages): string {
  if (error instanceof ApiError) {
    const known: Record<string, string> = {
      VERSION_CONFLICT: t.errors.VERSION_CONFLICT,
      PAIRING_NOT_REQUESTED: t.errors.PAIRING_NOT_REQUESTED,
      PAIRING_EXPIRED: t.errors.PAIRING_EXPIRED,
      CROSS_PROJECT: t.errors.CROSS_PROJECT,
      SESSION_UNAVAILABLE: t.errors.SESSION_UNAVAILABLE,
      NOT_LINKED: t.errors.NOT_LINKED,
      DIRECT_MEMBERS_FIXED: t.errors.DIRECT_MEMBERS_FIXED,
      ALREADY_EXISTS: t.errors.ALREADY_EXISTS,
      ADMIN_REQUIRED: t.errors.ADMIN_REQUIRED,
    };
    console.error(`[${error.code}] ${error.message}`, error.details);
    return known[error.code] ?? t.errors.actionFailed(error.message);
  }
  return error instanceof Error ? error.message : String(error);
}

function readInitialToken(): string {
  // `npm run console` passes the token in the URL hash fragment (never sent to
  // the server); copy it to sessionStorage and strip the hash immediately.
  const fragment = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (fragment !== null && fragment !== '') {
    window.sessionStorage.setItem(TOKEN_KEY, fragment);
    window.history.replaceState(null, '', window.location.pathname);
    return fragment;
  }
  return window.sessionStorage.getItem(TOKEN_KEY) ?? window.localStorage.getItem(LOGIN_KEY) ?? '';
}

function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => (window.localStorage.getItem(THEME_KEY) as Theme | null) ?? 'system');
  useEffect(() => {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && prefersDark.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    window.localStorage.setItem(THEME_KEY, theme);
    prefersDark.addEventListener('change', apply);
    return () => prefersDark.removeEventListener('change', apply);
  }, [theme]);
  return [theme, setTheme];
}

function Brand() {
  const { t } = useI18n();
  return (
    <div className="brand">
      {/* The AGORA mark in its heavy cut for small sizes; scripts/build-icon.mjs draws the same shapes in the same colours. */}
      <svg className="brand-mark" width="24" height="24" viewBox="0 0 512 512" aria-hidden="true">
        <defs>
          <radialGradient id="brand-tile" cx="0.5" cy="0.46" r="0.75">
            <stop offset="0" stopColor="#47586F" />
            <stop offset="0.5" stopColor="#394859" />
            <stop offset="1" stopColor="#28323F" />
          </radialGradient>
          <linearGradient id="brand-gold" gradientUnits="userSpaceOnUse" x1="150" y1="80" x2="370" y2="440">
            <stop offset="0" stopColor="#F2D32E" />
            <stop offset="1" stopColor="#D9B20E" />
          </linearGradient>
        </defs>
        <rect width="512" height="512" rx="114" fill="url(#brand-tile)" />
        <g fill="url(#brand-gold)">
          <path
            transform="rotate(-35 256 256) translate(256 256) scale(0.9) translate(-256 -256)"
            d="M241 93.52A170 170 0 1 0 241 418.48A170 170 0 0 1 241 93.52ZM271 93.52A170 170 0 1 1 271 418.48A170 170 0 0 0 271 93.52Z"
          />
          <path d="M256 202l54 54-54 54-54-54z" />
        </g>
      </svg>
      <span className="brand-name">{t.brandName}</span>
      <span className="brand-tagline">{t.brandTagline}</span>
    </div>
  );
}

type SignInMode = 'loading' | 'account' | 'setup' | 'credential';

function SignIn({ onToken, notice }: { onToken: (token: string) => void; notice: string }) {
  const { t, toggleLocale } = useI18n();
  const [mode, setMode] = useState<SignInMode>('loading');
  // What the service says about the account: whether there is one, and whether one can be made here.
  const [status, setStatus] = useState<{ account: boolean; setup_allowed: boolean } | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [value, setValue] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState(notice);
  useEffect(() => {
    setError(notice);
  }, [notice]);
  useEffect(() => {
    let cancelled = false;
    loginStatus()
      .then((answer) => {
        if (!cancelled) {
          setStatus(answer);
          setMode(answer.account ? 'account' : answer.setup_allowed ? 'setup' : 'credential');
        }
      })
      // An older service, or none: the credential is what is left.
      .catch(() => !cancelled && setMode('credential'));
    return () => {
      cancelled = true;
    };
  }, []);
  const explainFailure = (failure: unknown) =>
    failure instanceof ApiError && failure.code === 'LOGIN_FAILED'
      ? t.signIn.wrongAccount
      : failure instanceof ApiError && failure.code === 'RATE_LIMITED'
        ? t.signIn.tooManyAttempts
        : failure instanceof ApiError && failure.status === 401
          ? t.signIn.invalidToken
          : failure instanceof ApiError && failure.details.reason === 'password_short'
            ? t.signIn.passwordShort(Number(failure.details.minimum ?? 8))
            : t.signIn.connectFailed(explain(failure, t));
  const adopt = (login: { token: string }) => {
    window.sessionStorage.removeItem(TOKEN_KEY);
    window.localStorage.setItem(LOGIN_KEY, login.token);
    onToken(login.token);
  };
  const mismatch = mode === 'setup' && repeat !== '' && repeat !== password;
  const ready =
    mode === 'credential'
      ? value.trim() !== ''
      : mode === 'account'
        ? username.trim() !== '' && password !== ''
        : mode === 'setup' && username.trim() !== '' && password !== '' && repeat === password;
  const submit = async () => {
    if (!ready) {
      return;
    }
    setChecking(true);
    setError('');
    try {
      if (mode === 'account') {
        adopt(await signInWithAccount(username.trim(), password));
      } else if (mode === 'setup') {
        adopt(await createAccount(username.trim(), password));
      } else {
        const token = value.trim();
        await createApi(token).bootstrap();
        window.sessionStorage.setItem(TOKEN_KEY, token);
        onToken(token);
      }
    } catch (failure) {
      setError(explainFailure(failure));
    } finally {
      setChecking(false);
    }
  };
  const switchTo = (next: SignInMode) => {
    setError('');
    setMode(next);
  };
  return (
    <main className="signin">
      <form
        className="signin-card"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="signin-head">
          <Brand />
          <button type="button" className="btn btn-quiet btn-sm" title={t.topbar.langTitle} aria-label={t.topbar.langTitle} onClick={toggleLocale}>
            <Icon name="lang" size={15} />
            <span>{t.topbar.langShort}</span>
          </button>
        </div>
        <h1>{mode === 'setup' ? t.signIn.setupTitle : t.signIn.title}</h1>
        {mode === 'setup' && <p className="muted">{t.signIn.setupDesc}</p>}
        {(mode === 'account' || mode === 'setup') && (
          <>
            <label className="field">
              <span>{t.signIn.usernameLabel}</span>
              <input autoFocus autoComplete="username" spellCheck={false} autoCapitalize="none" value={username} onChange={(event) => setUsername(event.target.value)} />
            </label>
            <label className="field">
              <span>{t.signIn.passwordLabel}</span>
              <input type="password" autoComplete={mode === 'setup' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} />
              {mode === 'setup' && <small>{t.signIn.passwordHint}</small>}
            </label>
          </>
        )}
        {mode === 'setup' && (
          <label className="field">
            <span>{t.signIn.repeatLabel}</span>
            <input type="password" autoComplete="new-password" value={repeat} onChange={(event) => setRepeat(event.target.value)} aria-invalid={mismatch} />
            {mismatch && <small className="field-problem" role="alert">{t.signIn.repeatMismatch}</small>}
          </label>
        )}
        {mode === 'credential' && (
          <>
            <p className="muted">
              {status !== null && !status.account && !status.setup_allowed && <>{t.signIn.noAccountRemote} </>}
              {t.signIn.descBeforeToken}
              <code>admin-token.txt</code>
              {t.signIn.descMid}
              <code>npm run console</code>
              {t.signIn.descAfterCmd}
            </p>
            <label className="field">
              <span>{t.signIn.tokenLabel}</span>
              <input type="password" autoFocus autoComplete="off" spellCheck={false} placeholder="acmadmin_…" value={value} onChange={(event) => setValue(event.target.value)} />
            </label>
          </>
        )}
        {error !== '' && (
          <p className="form-error" role="alert">
            <Icon name="alert" size={14} /> {error}
          </p>
        )}
        <button type="submit" className={`btn btn-primary btn-lg ${checking ? 'is-busy' : ''}`} disabled={checking || !ready || mode === 'loading'} aria-busy={checking}>
          {mode === 'setup' ? t.signIn.setupSubmit : t.signIn.submit}
        </button>
        {/* The other way in, out of the way: the credential file is for the command line and for a forgotten password. */}
        {mode !== 'loading' && (
          <button type="button" className="signin-other" onClick={() => switchTo(mode === 'credential' ? (status?.account ? 'account' : 'setup') : 'credential')} hidden={mode === 'credential' && status !== null && !status.account && !status.setup_allowed}>
            {mode === 'credential' ? (status?.account ? t.signIn.useAccount : t.signIn.useSetup) : t.signIn.useCredential}
          </button>
        )}
      </form>
    </main>
  );
}

function Console({ token, onSignOut, onLogin, theme, setTheme }: { token: string; onSignOut: (notice: string) => void; onLogin: (token: string) => void; theme: Theme; setTheme: (theme: Theme) => void }) {
  const { t, toggleLocale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const api = useMemo(() => createApi(token), [token]);
  const [data, setData] = useState<Bootstrap | null>(null);
  const { setOperatorName } = useI18n();
  const operatorName = data?.settings.operator_name ?? '';
  useEffect(() => {
    setOperatorName(operatorName);
  }, [operatorName, setOperatorName]);
  // The same object as long as the faces are the same: every snapshot brings new objects,
  // and a new one here would have every avatar on the page drawn again.
  const avatarKey = JSON.stringify([data?.settings.avatars_enabled ?? true, data?.avatars ?? {}]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const avatars = useMemo(() => ({ enabled: data?.settings.avatars_enabled ?? true, custom: data?.avatars ?? {} }), [avatarKey]);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [view, setView] = useState<View>('workspace');
  const [settingsTab, setSettingsTab] = useState<{ tab: SettingsTab; at: string | null }>({ tab: 'general', at: null });
  const toastId = useRef(0);
  const refreshTimer = useRef<number | undefined>(undefined);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const restartPending = useRef(false);

  // Menus (details.menu) close on Escape and on a click anywhere else, like any menu.
  useEffect(() => {
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') {
        return;
      }
      for (const menu of document.querySelectorAll('details.menu[open]')) {
        if (event instanceof KeyboardEvent || !(event.target instanceof Node && menu.contains(event.target))) {
          menu.removeAttribute('open');
        }
      }
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, []);

  const notify = useCallback((tone: Toast['tone'], text: string) => {
    const id = ++toastId.current;
    setToasts((current) => [...current, { id, tone, text }]);
    window.setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), TOAST_LIFE[tone]);
  }, []);

  const load = useCallback(async () => {
    try {
      const snapshot = await api.bootstrap();
      // The same object when nothing changed: nothing that shows it has to be drawn again.
      setData((current) => (current !== null && JSON.stringify(current) === JSON.stringify(snapshot) ? current : snapshot));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) {
        onSignOut(tRef.current.console.sessionExpired);
      } else {
        notify('danger', tRef.current.console.refreshFailed(explain(failure, tRef.current)));
      }
    }
  }, [api, notify, onSignOut]);
  // One at a time. Who asks while one is under way gets the next one: the one under way may have
  // been answered before what they just did.
  const loading = useRef<Promise<void> | undefined>(undefined);
  const loadingNext = useRef<Promise<void> | undefined>(undefined);
  const refresh = useCallback((): Promise<void> => {
    const begin = () => {
      const mine = load().finally(() => { if (loading.current === mine) loading.current = undefined; });
      loading.current = mine;
      return mine;
    };
    if (loading.current === undefined) return begin();
    loadingNext.current ??= loading.current.then(() => { loadingNext.current = undefined; return begin(); });
    return loadingNext.current;
  }, [load]);

  const run = useCallback(
    async <T,>(action: () => Promise<T>, success?: string): Promise<T | undefined> => {
      try {
        const result = await action();
        await refresh();
        if (success !== undefined) {
          notify('ok', success);
        }
        return result;
      } catch (failure) {
        notify('danger', explain(failure, tRef.current));
        if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') {
          await refresh();
        }
        return undefined;
      }
    },
    [notify, refresh],
  );

  // Load initial snapshot, then follow committed events from its watermark.
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    let stopped = false;
    // Events come in bursts (one check-in of a session reads fifteen messages at once). They
    // are shown in batches, and the snapshot of everything is fetched once for a burst, and
    // every two seconds while they keep coming, not once for each; on a page nobody sees not at
    // all, but as soon as it is seen again.
    let waiting: EventRecord[] = [];
    let flushTimer: number | undefined;
    let lastRefresh = 0;
    let missed = false;
    const onSeen = () => { if (!document.hidden && missed) { missed = false; lastRefresh = Date.now(); void refresh(); } };
    document.addEventListener('visibilitychange', onSeen);
    const onEvent = (event: EventRecord) => {
      cursor = event.event_id;
      waiting.push(event);
      if (flushTimer === undefined) {
        flushTimer = window.setTimeout(() => {
          flushTimer = undefined;
          const batch = waiting;
          waiting = [];
          setEvents((current) => [...current, ...batch].slice(-MAX_EVENTS));
        }, 150);
      }
      if (refreshTimer.current === undefined) {
        refreshTimer.current = window.setTimeout(
          () => {
            refreshTimer.current = undefined;
            if (document.hidden) { missed = true; return; }
            lastRefresh = Date.now();
            void refresh();
          },
          Math.max(250, 2000 - (Date.now() - lastRefresh)),
        );
      }
    };
    const loop = async () => {
      // The first snapshot: without it there is nothing to show, so a failure is said once
      // and the load is tried again until it works.
      for (let attempt = 0; !stopped; attempt += 1) {
        try {
          const snapshot = await api.bootstrap();
          setData(snapshot);
          cursor = Math.max(0, snapshot.event_watermark - 100);
          break;
        } catch (failure) {
          if (failure instanceof ApiError && failure.status === 401) {
            onSignOut(tRef.current.console.sessionExpired);
            return;
          }
          if (attempt === 0) {
            notify('danger', tRef.current.console.refreshFailed(explain(failure, tRef.current)));
          }
          await new Promise((done) => window.setTimeout(done, 2000));
        }
      }
      let delay = 800;
      while (!stopped) {
        try {
          await followEvents(token, cursor, onEvent, () => {
            setConnection('live');
            delay = 800;
            void refresh();
            if (restartPending.current) {
              restartPending.current = false;
              notify('ok', tRef.current.console.restarted);
            }
          }, controller.signal);
        } catch (failure) {
          if (stopped) {
            return;
          }
          if (failure instanceof ApiError && failure.status === 401) {
            onSignOut(tRef.current.console.sessionExpired);
            return;
          }
        }
        if (stopped) {
          return;
        }
        setConnection('reconnecting');
        await new Promise((done) => window.setTimeout(done, delay));
        delay = Math.min(delay * 2, 5000);
      }
    };
    void loop();
    return () => {
      stopped = true;
      controller.abort();
      document.removeEventListener('visibilitychange', onSeen);
      window.clearTimeout(refreshTimer.current);
      refreshTimer.current = undefined;
      window.clearTimeout(flushTimer);
    };
  }, [api, token, refresh, onSignOut, notify]);

  const restart = async () => {
    if (data?.service.mcp_url === undefined) {
      notify('danger', t.console.restartNotManaged);
      return;
    }
    try {
      restartPending.current = true;
      await api.restartService(data.service.mcp_url);
      notify('ok', t.console.restarting);
    } catch (failure) {
      restartPending.current = false;
      notify('danger', t.console.restartFailed(explain(failure, t)));
    }
  };

  if (data === null) {
    return (
      <main className="signin">
        <div className="loading">
          <Brand />
          <p className="muted">{t.console.loading}</p>
        </div>
      </main>
    );
  }

  const pending =
    data.sessions.filter((session) => session.status === 'requested').length +
    data.proposals.filter((proposal) => proposal.status === 'pending').length +
    data.bot_requests.filter((entry) => entry.status === 'held').length;
  const state: ConsoleState = { api, data, events, connection, refresh, notify, run, openSettings: (tab, at) => { setSettingsTab({ tab, at: at ?? null }); setView('settings'); }, requestRestart: () => setConfirmRestart(true), adoptLogin: onLogin };
  const tabs: { id: View; label: string; icon: string; badge?: number }[] = [
    { id: 'workspace', label: t.nav.workspace, icon: 'chat' },
    { id: 'overview', label: t.nav.overview, icon: 'chart' },
    { id: 'running', label: t.nav.running, icon: 'terminal' },
    { id: 'cloud', label: t.nav.cloud, icon: 'cloud' },
    { id: 'storage', label: t.nav.storage, icon: 'archive' },
    { id: 'places', label: t.nav.places, icon: 'broom' },
    { id: 'manage', label: t.nav.manage, icon: 'checks' },
    { id: 'agents', label: t.nav.agents, icon: 'agents', badge: pending },
    { id: 'events', label: t.nav.events, icon: 'pulse' },
    { id: 'settings', label: t.nav.settings, icon: 'sliders' },
  ];
  const nextTheme: Theme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
  const themeLabel = { system: t.topbar.themeSystem, light: t.topbar.themeLight, dark: t.topbar.themeDark }[theme];

  return (
    <ConsoleContext.Provider value={state}>
      <AvatarContext.Provider value={avatars}>
      <div className="app">
        <header className="topbar">
          <Brand />
          <span className="crumb">{tabs.find((tab) => tab.id === view)?.label}</span>
          <div className="topbar-end">
            {connection === 'live' && <Pill tone="ok">{t.topbar.live}</Pill>}
            {connection === 'connecting' && <Pill tone="muted">{t.topbar.connecting}</Pill>}
            {connection === 'reconnecting' && <Pill tone="warn">{t.topbar.reconnecting}</Pill>}
            <button type="button" className="btn btn-quiet btn-sm" title={t.topbar.restartTitle} aria-label={t.topbar.restart} onClick={() => setConfirmRestart(true)}>
              <Icon name="restart" size={16} />
              <span className="wide-only">{t.topbar.restart}</span>
            </button>
            <button type="button" className="btn btn-quiet btn-sm" title={t.topbar.langTitle} aria-label={t.topbar.langTitle} onClick={toggleLocale}>
              <Icon name="lang" size={16} />
              <span>{t.topbar.langShort}</span>
            </button>
            <button type="button" className="btn btn-quiet btn-sm" title={t.topbar.themeTitle} aria-label={t.topbar.themeTitle} onClick={() => setTheme(nextTheme)}>
              <Icon name={theme === 'dark' ? 'moon' : 'sun'} size={16} />
              <span className="wide-only">{themeLabel}</span>
            </button>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => {
                // A login is ended at the service too; the installation's credential is only forgotten here.
                if (token.startsWith('acmlogin_')) {
                  void api.signOut().catch(() => undefined);
                }
                onSignOut('');
              }}
            >
              {t.topbar.signOut}
            </button>
          </div>
        </header>
        <div className="frame">
          <nav className="rail" aria-label={t.nav.ariaLabel}>
            {tabs.map((tab) => (
              <button key={tab.id} type="button" className={`nav-item ${view === tab.id ? 'is-active' : ''}`} aria-current={view === tab.id ? 'page' : undefined} aria-label={tab.label} title={tab.label} onClick={() => setView(tab.id)}>
                <Icon name={tab.icon} size={18} />
                <span>{tab.label}</span>
                {tab.badge !== undefined && tab.badge > 0 && <span className="nav-count" aria-label={t.nav.pendingCount(tab.badge)} title={t.nav.pendingCount(tab.badge)}>{tab.badge}</span>}
              </button>
            ))}
          </nav>
          <div className="desk">
            {connection === 'reconnecting' && (
              <div className="notice-banner" role="status">
                <Icon name="clock" /> {t.console.reconnectBanner}
              </div>
            )}
            <Guard key={view}>
              {view === 'workspace' && <WorkspaceView onOpenAgents={() => setView('agents')} />}
              {view === 'overview' && <OverviewView />}
              {view === 'running' && <RunningView />}
              {(view === 'cloud' || view === 'thunder') && <CloudView />}
              {view === 'storage' && <StorageView />}
              {view === 'places' && <PlacesView />}
              {view === 'manage' && <ManageView />}
              {view === 'agents' && <AgentsView />}
              {view === 'events' && <EventsView />}
              {view === 'settings' && <SettingsView {...settingsTab} onTab={(tab) => setSettingsTab({ tab, at: null })} />}
            </Guard>
          </div>
        </div>
        {confirmRestart && (
          <ConfirmDialog
            title={t.restartDialog.title}
            message={t.restartDialog.message}
            confirmLabel={t.restartDialog.confirm}
            destructive={false}
            onConfirm={restart}
            onClose={() => setConfirmRestart(false)}
          />
        )}
        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast-${toast.tone}`} style={{ '--life': `${TOAST_LIFE[toast.tone]}ms` } as CSSProperties}>
              <Icon name={toast.tone === 'ok' ? 'check' : 'alert'} size={15} />
              <span>{toast.text}</span>
            </div>
          ))}
        </div>
      </div>
      </AvatarContext.Provider>
    </ConsoleContext.Provider>
  );
}

/** What a read from the service came to when it failed: kept so that the place it belongs to can say so. */
export interface Failure {
  error: unknown;
}

/** Stands where something could not be read from the service: what went wrong, and a way to try again. */
export function LoadFailed({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div className="load-failed" role="alert">
      <span className="load-failed-text">
        <strong>{t.common.loadFailed}</strong>
        <span className="muted small">{explain(failure.error, t)}</span>
      </span>
      <button type="button" className="btn btn-sm" onClick={onRetry}>{t.common.retry}</button>
    </div>
  );
}

/**
 * Closes a side panel on Escape. A dialog or an open menu above it takes the key first, and
 * so does a field that is being typed in: the first Escape leaves the field, the next closes.
 */
export function useEscape(onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[role="dialog"], details.menu[open]') !== null) {
        return;
      }
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName)) {
        focused.blur();
        return;
      }
      latest.current();
    };
    // Before the handler that closes menus, so that a menu that is open is still seen as open.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

/** Modal dialog container used across create, edit, and confirmation flows. */
export function Dialog({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useI18n();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // Drawn at the top of the page, wherever it was asked from: inside a side panel it would
  // be held to the panel's own box and dim only that.
  return createPortal(
    <div className="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className={`dialog ${wide ? 'dialog-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="btn btn-quiet btn-icon" aria-label={t.common.close} onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </section>
    </div>,
    document.body,
  );
}

/** In-app confirmation dialog for destructive or service-level actions. */
export function ConfirmDialog({ title, message, confirmLabel, onConfirm, onClose, destructive = true, blocked = false, children }: { title: string; message: string; confirmLabel: string; onConfirm: () => unknown; onClose: () => void; destructive?: boolean; /** Something in the dialog has to be set first. */ blocked?: boolean; children?: ReactNode }) {
  const { t } = useI18n();
  const confirm = async () => {
    const result = await onConfirm();
    if (result !== false) onClose();
  };
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="form">
        <p className="muted">{message}</p>
        {children}
        <div className="form-actions">
          <button type="button" className="btn btn-quiet" autoFocus onClick={onClose}>{t.common.cancel}</button>
          <ActionButton className={`btn ${destructive ? 'btn-destructive' : 'btn-primary'}`} disabled={blocked} onAction={confirm}>{confirmLabel}</ActionButton>
        </div>
      </div>
    </Dialog>
  );
}

export function App() {
  const [token, setToken] = useState(readInitialToken);
  const [notice, setNotice] = useState('');
  const signOut = useCallback((reason: string) => {
    window.sessionStorage.removeItem(TOKEN_KEY);
    window.localStorage.removeItem(LOGIN_KEY);
    setNotice(reason);
    setToken('');
  }, []);
  const adoptLogin = useCallback((login: string) => {
    window.sessionStorage.removeItem(TOKEN_KEY);
    window.localStorage.setItem(LOGIN_KEY, login);
    setToken(login);
  }, []);
  const [theme, setTheme] = useTheme();
  return token === '' ? <SignIn onToken={setToken} notice={notice} /> : <Console token={token} onSignOut={signOut} onLogin={adoptLogin} theme={theme} setTheme={setTheme} />;
}
