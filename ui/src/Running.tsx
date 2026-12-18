// Running view: what is at work on this computer for the applications. The
// command lines that run (how many, where, who started each, whether they still
// move), and for every connected application its windows, when it was last
// heard from and what went wrong lately. Read again every few seconds while the
// page is in view.
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { AccountPoolChange, ColabAccount as ColabAccountState, ColabJob, ColabRuntime, ColabState, RunningLoad, RunningPool, RunningProcess, RunningSession, RunningView as Running, ToolAccount } from './api';
import { ConfirmDialog, useConsole } from './App';
import { ActionButton, Icon, MoreButton, Pill, ProviderMark, Segmented, SubmitButton, Switch, formatFullTime, formatTime, useBusy } from './format';
import { useI18n, type Messages } from './i18n';

const REFRESH_MS = 5000;
// An application as the scan names it, and the provider its face and name are kept under.
const PROVIDER_OF_APP: Record<string, string> = { claude: 'anthropic', codex: 'openai', antigravity: 'google', 'grok-build': 'xai-build', cursor: 'cursor' };
const APP_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', 'grok-build': 'Grok Build', cursor: 'Cursor' };
const APP_OF_PROVIDER: Record<string, string> = Object.fromEntries(Object.entries(PROVIDER_OF_APP).map(([app, provider]) => [provider, app]));
const ACTIVITY_TONE: Record<string, string> = { working: 'ok', new: 'muted', waiting: 'muted', quiet: 'warn', stalled: 'danger' };
// Shown first: what needs a look.
const ACTIVITY_ORDER: Record<string, number> = { stalled: 0, quiet: 1, working: 2, new: 3, waiting: 4 };

type RoleFilter = 'all' | 'job' | 'session' | 'terminal';

const SOURCE_NAME: Record<string, string> = { cockpit: 'Cockpit Tools' };

/** What an account is called: what was written down for it, who the multi-account tool says it is, or the name of its folder. */
function accountName(pool: RunningPool, t: Messages): string {
  return pool.label ?? pool.account ?? (pool.pool === 'default' ? t.running.poolDefault : pool.pool);
}

/** Folders that run under one account are one account: the pools of an application, grouped, the usual account first. */
function byAccount<Pool extends RunningPool>(pools: Pool[]): Pool[][] {
  const groups: Pool[][] = [];
  for (const pool of pools) {
    const group = pool.account_key === undefined ? undefined : groups.find((entry) => entry[0].account_key === pool.account_key);
    if (group === undefined) {
      groups.push([pool]);
    } else {
      group.push(pool);
    }
  }
  const usual = (group: Pool[]) => group.some((pool) => pool.pool === 'default');
  for (const group of groups) {
    group.sort((left, right) => Number(right.pool === 'default') - Number(left.pool === 'default'));
  }
  return groups.sort((left, right) => Number(usual(right)) - Number(usual(left)));
}

/** Accounts of an application that still take tasks. */
function withRoom(pools: RunningPool[]): RunningPool[] {
  return pools.filter((pool) => pool.out_of_quota_until === undefined && pool.resting_until === undefined && pool.room !== 0);
}

/** How an application stands, at a glance: the worst thing that is true of it. */
function standing(session: RunningSession | undefined, processes: RunningProcess[], pools: RunningPool[], now: number, t: Messages): { tone: string; label: string } {
  if (session?.out_of_quota) {
    // Its conversations are out; when another account still takes tasks, that is not the whole application.
    const name = session.out_of_quota.account === undefined || session.out_of_quota.account === 'default' ? t.running.poolDefault : session.out_of_quota.account;
    return withRoom(pools).length > 0 ? { tone: 'warn', label: t.running.stAccountOut(name) } : { tone: 'danger', label: t.running.stOutOfQuota };
  }
  const out = pools.filter((pool) => pool.out_of_quota_until !== undefined).length;
  if (out > 0) {
    return out === pools.length ? { tone: 'danger', label: t.running.stOutOfQuota } : { tone: 'warn', label: t.running.stSomeOut(out) };
  }
  if (processes.some((entry) => entry.activity.state === 'stalled')) {
    return { tone: 'danger', label: t.running.stStalled };
  }
  if (session?.recent_failure) {
    return { tone: 'warn', label: t.running.stFailure };
  }
  if ((session?.windows.busy ?? 0) > 0 || processes.some((entry) => entry.activity.state === 'working')) {
    return { tone: 'ok', label: t.running.stWorking };
  }
  if (session === undefined) {
    return { tone: 'muted', label: t.running.stNotConnected };
  }
  const quiet = session.last_seen_at === null ? Infinity : now - Date.parse(session.last_seen_at);
  if (quiet < 10 * 60_000) {
    return { tone: 'ok', label: t.running.stOnline };
  }
  return quiet < 24 * 3600_000 ? { tone: 'muted', label: t.running.stIdle } : { tone: 'muted', label: t.running.stAway };
}

/** A thin bar: how much of something is used or left, with a mark where what is kept of it begins. */
function Meter({ value, tone = 'ink', mark, label }: { value: number; tone?: 'ink' | 'accent' | 'ok' | 'warn' | 'danger' | 'muted'; mark?: number; label?: string }) {
  const part = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  return (
    <span className={`meter meter-${tone}`} role={label === undefined ? undefined : 'img'} aria-label={label} title={label} aria-hidden={label === undefined ? true : undefined}>
      <span className="meter-fill" style={{ width: `${part * 100}%` }} />
      {mark !== undefined && mark > 0 && mark < 1 && <span className="meter-mark" style={{ left: `${mark * 100}%` }} />}
    </span>
  );
}

/**
 * How many tasks may run at once, and how much of every account's quota is kept from being
 * used up: said in a line, changed behind "...". The sessions that dispatch work are given
 * the same numbers.
 */
function Limits({ load, onChanged }: { load: RunningLoad; onChanged: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const total = load.tasks.limit ?? 0;
  const perAccount = load.per_account_limit ?? 0;
  const keepPercent = load.quota_reserve?.percent ?? 0;
  const keepAmount = load.quota_reserve?.amount ?? 0;
  const [draft, setDraft] = useState({ total: String(total), perAccount: String(perAccount), keepPercent: String(keepPercent), keepAmount: String(keepAmount) });
  const savedOrder = load.agent_order ?? [];
  const [order, setOrder] = useState<string[]>(savedOrder);
  const orderChanged = order.join() !== savedOrder.join();
  const [busy, track] = useBusy();
  useEffect(() => {
    setDraft({ total: String(total), perAccount: String(perAccount), keepPercent: String(keepPercent), keepAmount: String(keepAmount) });
  }, [total, perAccount, keepPercent, keepAmount]);
  useEffect(() => {
    setOrder(load.agent_order ?? []);
  }, [load.agent_order?.join()]);
  const wanted = { total: Number(draft.total), perAccount: Number(draft.perAccount), keepPercent: Number(draft.keepPercent), keepAmount: Number(draft.keepAmount) };
  const valid = Object.values(draft).every((value) => value.trim() !== '')
    && [wanted.total, wanted.perAccount].every((value) => Number.isInteger(value) && value >= 0 && value <= 1000)
    && Number.isInteger(wanted.keepPercent) && wanted.keepPercent >= 0 && wanted.keepPercent <= 99
    && Number.isFinite(wanted.keepAmount) && wanted.keepAmount >= 0;
  const limitsChanged = wanted.total !== total || wanted.perAccount !== perAccount;
  const keepChanged = wanted.keepPercent !== keepPercent || wanted.keepAmount !== keepAmount;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void track(run(async () => {
      if (limitsChanged) {
        await api.setParallelLimits(wanted.total, wanted.perAccount);
      }
      if (keepChanged) {
        await api.setQuotaReserve(wanted.keepPercent, wanted.keepAmount);
      }
      if (orderChanged) {
        await api.setAgentOrder(order);
      }
      return true;
    }, t.running.limitsSaved)).then((saved) => {
      if (saved !== undefined) {
        setOpen(false);
        onChanged();
      }
    });
  };
  return (
    <section className={`run-limits ${open ? 'is-open' : ''}`}>
      <div className="run-limits-line">
        <Icon name="sliders" size={16} />
        <span>{t.running.limitsLine(total, perAccount)}</span>
        {(keepPercent > 0 || keepAmount > 0) && <span className="run-limits-keep">{t.running.keepLine(keepPercent, keepAmount)}</span>}
        {savedOrder.length > 0 && <span className="run-limits-keep">{t.running.agentOrderLine(savedOrder.map((app) => APP_NAME[app] ?? app).join(' > '))}</span>}
        <span className="muted small run-limits-hint">{t.running.limitsHint}</span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.limitsEditAria} />
      </div>
      {open && (
        <form className="run-limits-form" onSubmit={submit}>
          <label>
            <span>{t.running.limitTotal}</span>
            <input type="number" min={0} max={1000} step={1} value={draft.total} onChange={(event) => setDraft({ ...draft, total: event.target.value })} />
          </label>
          <label>
            <span>{t.running.limitPerAccount}</span>
            <input type="number" min={0} max={1000} step={1} value={draft.perAccount} onChange={(event) => setDraft({ ...draft, perAccount: event.target.value })} />
          </label>
          <label>
            <span>{t.running.limitKeepPercent}</span>
            <input type="number" min={0} max={99} step={1} value={draft.keepPercent} onChange={(event) => setDraft({ ...draft, keepPercent: event.target.value })} />
          </label>
          <label>
            <span>{t.running.limitKeepAmount}</span>
            <input type="number" min={0} step="0.01" value={draft.keepAmount} onChange={(event) => setDraft({ ...draft, keepAmount: event.target.value })} />
          </label>
          <div className="run-agent-order" role="group" aria-label={t.running.agentOrder} title={t.running.agentOrderHint}>
            <span>{t.running.agentOrder}</span>
            <div className="run-agent-order-chips">
              {ACCOUNT_APPS.map((app) => {
                const place = order.indexOf(app);
                return (
                  <button
                    key={app}
                    type="button"
                    className={`run-agent-chip ${place >= 0 ? 'is-on' : ''}`}
                    aria-pressed={place >= 0}
                    onClick={() => setOrder(place >= 0 ? order.filter((entry) => entry !== app) : [...order, app])}
                  >
                    {place >= 0 && <span className="run-agent-place">{place + 1}</span>}
                    <ProviderMark provider={PROVIDER_OF_APP[app] ?? app} size="sm" />
                    {APP_NAME[app] ?? app}
                  </button>
                );
              })}
              {order.length > 0 && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setOrder([])}>{t.running.agentOrderClear}</button>}
            </div>
          </div>
          <SubmitButton busy={busy} disabled={!valid || (!limitsChanged && !keepChanged && !orderChanged)}>{t.common.save}</SubmitButton>
          <p className="muted small">{t.running.agentOrderHint}</p>
          <p className="muted small">{t.running.limitsNote}</p>
          <p className="muted small">{t.running.keepNote}</p>
        </form>
      )}
    </section>
  );
}

type Account = RunningPool & { app: string; tool?: ToolAccount[]; main?: string | null; next?: boolean; order?: string[] };
const RANK = { first: 0, normal: 1, last: 2 } as const;
const rankOf = (account: RunningPool) => RANK[account.priority ?? 'normal'];
const ACCOUNT_APPS = ['claude', 'codex', 'antigravity', 'grok-build', 'cursor'];
const ACCOUNT_TEXTS = ['label', 'home', 'launcher', 'workdir', 'note'] as const;

/** A time as a date-and-time field takes it, in the browser's own zone. */
function localInput(iso: string | undefined): string {
  if (iso === undefined) {
    return '';
  }
  const at = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** What is decided and written down about one account; for a new one, also which it is. Only what was changed is sent. */
function AccountForm({ account, perAccount, keep, onDone }: { account: Account | null; perAccount: number | null; keep: RunningLoad['quota_reserve']; onDone: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [busy, track] = useBusy();
  const [forgetting, setForgetting] = useState(false);
  const known = {
    app: account?.app ?? 'codex',
    pool: account?.pool ?? '',
    limit: account?.own_limit ? String(account.limit ?? '') : '',
    rest: localInput(account?.resting_until),
    label: account?.label ?? '',
    home: account?.home ?? '',
    launcher: account?.launcher ?? '',
    workdir: account?.workdir ?? '',
    note: account?.note ?? '',
    main: account?.main ?? '',
    // What is kept of its quota, where that was said for this account and not for every account.
    keepPercent: account?.reserve?.own_percent ? String(account.reserve.percent ?? 0) : '',
    keepAmount: account?.reserve?.own_amount ? String(account.reserve.amount ?? 0) : '',
    weight: account?.weight !== undefined ? String(account.weight) : '',
    // What is left of its quota, where somebody wrote it down (no tool reads it).
    quotaLeft: account?.quota?.told_at !== undefined ? String(account.quota.left_percent) : '',
    quotaResets: account?.quota?.told_at !== undefined ? localInput(account.quota.resets_at ?? undefined) : '',
  };
  // An account a tool reads, or a prepaid key, has its quota told; the others can have it written down.
  const tellable = account === null || ((account.quota === undefined || account.quota.told_at !== undefined) && account.balance === undefined);
  // The usual account, where a multi-account tool manages accounts: which of them it is.
  const choosable = account?.pool === 'default' && (account.tool?.length ?? 0) > 0 ? (account.tool ?? []).filter((entry) => !entry.off || entry.key === account.main) : [];
  const [draft, setDraft] = useState(known);
  // How it is started is written down once and seldom read: folded away unless something stands there, or the account is new.
  const [more, setMore] = useState(account === null || known.home !== '' || known.launcher !== '' || known.workdir !== '' || known.note !== '');
  const field = (name: keyof typeof known) => ({ value: draft[name], onChange: (event: { target: { value: string } }) => setDraft({ ...draft, [name]: event.target.value }) });
  const limit = draft.limit.trim() === '' ? null : Number(draft.limit);
  const keepPercent = draft.keepPercent.trim() === '' ? null : Number(draft.keepPercent);
  const keepAmount = draft.keepAmount.trim() === '' ? null : Number(draft.keepAmount);
  const weight = draft.weight.trim() === '' ? null : Number(draft.weight);
  const quotaLeft = draft.quotaLeft.trim() === '' ? null : Number(draft.quotaLeft);
  const change: AccountPoolChange = { app: account?.app ?? draft.app, pool: account?.pool ?? (draft.pool.trim() === '' ? 'default' : draft.pool.trim()) };
  let changed = 0;
  for (const name of ACCOUNT_TEXTS) {
    if (draft[name].trim() !== known[name]) {
      change[name] = draft[name].trim() === '' ? null : draft[name].trim();
      changed += 1;
    }
  }
  if (draft.limit.trim() !== known.limit) {
    change.limit = limit;
    changed += 1;
  }
  if (draft.rest !== known.rest) {
    change.rest_until = draft.rest === '' ? null : new Date(draft.rest).toISOString();
    changed += 1;
  }
  if (draft.main !== known.main) {
    change.main_account = draft.main === '' ? null : draft.main;
    changed += 1;
  }
  const kept: Pick<AccountPoolChange, 'reserve_percent' | 'reserve_amount'> = {};
  if (draft.keepPercent.trim() !== known.keepPercent) {
    kept.reserve_percent = keepPercent;
    changed += 1;
  }
  if (draft.keepAmount.trim() !== known.keepAmount) {
    kept.reserve_amount = keepAmount;
    changed += 1;
  }
  Object.assign(change, kept);
  if (draft.weight.trim() !== known.weight) {
    change.weight = weight;
    changed += 1;
  }
  if (draft.quotaLeft.trim() !== known.quotaLeft) {
    change.quota_left = quotaLeft;
    changed += 1;
  }
  if (draft.quotaResets !== known.quotaResets && quotaLeft !== null) {
    change.quota_resets_at = draft.quotaResets === '' ? null : new Date(draft.quotaResets).toISOString();
    changed += 1;
  }
  const valid = changed > 0 && (limit === null || (Number.isInteger(limit) && limit >= 1 && limit <= 1000)) && (draft.rest === '' || !Number.isNaN(Date.parse(draft.rest)))
    && (keepPercent === null || (Number.isInteger(keepPercent) && keepPercent >= 0 && keepPercent <= 99)) && (keepAmount === null || (Number.isFinite(keepAmount) && keepAmount >= 0))
    && (weight === null || (Number.isInteger(weight) && weight >= 1 && weight <= 100)) && (quotaLeft === null || (Number.isInteger(quotaLeft) && quotaLeft >= 0 && quotaLeft <= 100))
    && (draft.quotaResets === '' || Date.parse(draft.quotaResets) > Date.now());
  // What can be kept of an account is what is known of it: a quota window told in percent, a prepaid balance.
  const percentField = account !== null && (account.quota !== undefined || known.keepPercent !== '' || quotaLeft !== null);
  const amountField = account !== null && (account.balance !== undefined || known.keepAmount !== '');
  const written = [draft.home, draft.workdir, draft.launcher, draft.note].filter((value) => value.trim() !== '').length;
  const name = account === null ? '' : account.label ?? (account.pool === 'default' ? t.running.poolDefault : account.pool);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void track(run(async () => {
      const saved = await api.setAccountPool(change);
      // What is kept is the account's: its other folders are told the same.
      if (account !== null && Object.keys(kept).length > 0) {
        for (const pool of account.shares_account_with ?? []) {
          await api.setAccountPool({ app: account.app, pool, ...kept });
        }
      }
      return saved;
    }, t.running.accountSaved)).then((saved) => saved !== undefined && onDone());
  };
  return (
    <>
    <form className="run-account-form" onSubmit={submit}>
      {account === null && (
        <>
          <label>
            <span>{t.running.aApp}</span>
            <select value={draft.app} onChange={(event) => setDraft({ ...draft, app: event.target.value })}>
              {ACCOUNT_APPS.map((app) => <option key={app} value={app}>{APP_NAME[app] ?? app}</option>)}
            </select>
          </label>
          <label>
            <span>{t.running.aPool}</span>
            <input className="mono" maxLength={64} placeholder="default" {...field('pool')} />
          </label>
        </>
      )}
      {choosable.length > 0 && (
        <label className="is-full" title={t.running.aMainHint}>
          <span>{t.running.aMain}</span>
          <select value={draft.main} onChange={(event) => setDraft({ ...draft, main: event.target.value })}>
            <option value="">{t.running.aMainNone}</option>
            {choosable.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {[entry.account, entry.plan, entry.quota !== undefined ? t.running.accountLeft(entry.quota.left_percent) : entry.balance !== undefined ? t.running.accountBalance(entry.balance) : '', entry.current ? t.running.aMainCurrent : ''].filter((part) => part !== '').join(' · ')}
              </option>
            ))}
          </select>
          <span className="muted small">{t.running.aMainHint}</span>
        </label>
      )}
      <label>
        <span>{t.running.aLabel}</span>
        <input maxLength={40} {...field('label')} />
      </label>
      <label>
        <span>{t.running.aLimit}</span>
        <input type="number" min={1} max={1000} step={1} placeholder={t.running.aLimitDefault(perAccount)} {...field('limit')} />
      </label>
      <label className={account !== null && !percentField && !amountField ? 'is-wide' : ''}>
        <span>{t.running.aRest}</span>
        <input type="datetime-local" {...field('rest')} />
      </label>
      {percentField && (
        <label title={t.running.aKeepHint}>
          <span>{t.running.aKeepPercent}</span>
          <input type="number" min={0} max={99} step={1} placeholder={t.running.aKeepPercentDefault(keep?.percent ?? null)} {...field('keepPercent')} />
        </label>
      )}
      {amountField && (
        <label title={t.running.aKeepHint}>
          <span>{t.running.aKeepAmount}</span>
          <input type="number" min={0} step="0.01" placeholder={t.running.aKeepAmountDefault(keep?.amount ?? null)} {...field('keepAmount')} />
        </label>
      )}
      <label title={t.running.aWeightHint}>
        <span>{t.running.aWeight}</span>
        <input type="number" min={1} max={100} step={1} placeholder="1" {...field('weight')} />
      </label>
      {tellable && (
        <>
          <label title={t.running.aQuotaLeftHint}>
            <span>{t.running.aQuotaLeft}</span>
            <input type="number" min={0} max={100} step={1} {...field('quotaLeft')} />
          </label>
          <label>
            <span>{t.running.aQuotaResets}</span>
            <input type="datetime-local" disabled={quotaLeft === null} {...field('quotaResets')} />
          </label>
        </>
      )}
      <details className="run-fold" open={more} onToggle={(event) => setMore(event.currentTarget.open)}>
        <summary>
          {t.running.aStartInfo}
          {written > 0 && <span className="count">{written}</span>}
        </summary>
        <div className="run-fold-body">
          <label title={t.running.aHomeHint}>
            <span>{t.running.aHome}</span>
            <input className="mono" maxLength={200} placeholder={t.running.aHomeHint} {...field('home')} />
          </label>
          <label title={t.running.aWorkdirHint}>
            <span>{t.running.aWorkdir}</span>
            <input className="mono" maxLength={200} placeholder={t.running.aWorkdirHint} {...field('workdir')} />
          </label>
          <label title={t.running.aLauncherHint}>
            <span>{t.running.aLauncher}</span>
            <input maxLength={200} placeholder={t.running.aLauncherHint} {...field('launcher')} />
          </label>
          <label>
            <span>{t.running.aNote}</span>
            <input maxLength={120} {...field('note')} />
          </label>
        </div>
      </details>
      <div className="run-account-foot">
        <SubmitButton busy={busy} disabled={!valid}>{t.common.save}</SubmitButton>
        {account !== null && <button type="button" className="btn btn-quiet" onClick={() => setForgetting(true)}>{t.running.accountForget}</button>}
        <span className="muted small">
          {account?.changed_by !== undefined && `${t.running.accountChanged(account.changed_by === 'operator' ? t.running.byOperator : account.changed_by, formatFullTime(account.changed_at ?? null, t.dateLocale))} · `}
          {t.running.aSecrets}
        </span>
      </div>
    </form>
      {forgetting && account !== null && (
        <ConfirmDialog
          title={t.running.forgetTitle}
          message={t.running.forgetMessage(name)}
          confirmLabel={t.running.accountForget}
          onClose={() => setForgetting(false)}
          onConfirm={() => run(() => api.setAccountPool({ app: account.app, pool: account.pool, forget: true }), t.running.accountForgotten).then((forgotten) => {
            setForgetting(false);
            if (forgotten !== undefined) {
              onDone();
            }
          })}
        />
      )}
    </>
  );
}

/** The plan of an account, where it says more than the name does: two accounts of one name differ by it. */
function planOf(name: string, plan: string | undefined): string {
  return plan === undefined || plan === '' || plan.toLowerCase() === name.toLowerCase() || name.startsWith('API key') ? '' : plan;
}

/**
 * Whether an account is in use: one that is not gets no task and is told to no session. An
 * account of the multi-account tool is switched as a whole, by the tool's key of it (every
 * folder it has or gets); anything else folder by folder.
 */
function AccountUse({ app, accountKey, accounts, used, name, onChanged, bare = false }: { app: string; accountKey?: string; accounts: Account[]; used: boolean; name: string; onChanged: () => void; bare?: boolean }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const flip = (
    <Switch
      checked={used}
      label={t.running.accountUse(name)}
      onChange={(next) => run(async () => {
        if (accountKey !== undefined) {
          await api.setAccountPool({ app, account_key: accountKey, off: !next });
          return;
        }
        for (const account of accounts) {
          await api.setAccountPool({ app, pool: account.pool, off: !next });
        }
      }, next ? t.running.accountOn : t.running.accountOff).then(onChanged)}
    />
  );
  return bare ? flip : (
    <div className="run-account-use" title={t.running.accountUseHint}>
      {flip}
      <span>{t.running.accountUseLabel}</span>
    </div>
  );
}

/**
 * The place of an account in the order they are used in: before the others, as usual, or
 * only when no other has room. Changed at once, like the switch above it.
 */
function AccountPriority({ account, name, onChanged }: { account: Account; name: string; onChanged: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const value = account.priority ?? 'normal';
  const said = { first: t.running.prioritySetFirst, normal: t.running.prioritySetNormal, last: t.running.prioritySetLast };
  return (
    <div className="run-account-use run-account-priority" title={t.running.priorityHint}>
      <Segmented
        size="sm"
        label={t.running.priorityAria(name)}
        value={value}
        options={[{ id: 'first', label: t.running.priorityFirst }, { id: 'normal', label: t.running.priorityNormal }, { id: 'last', label: t.running.priorityLast }]}
        onChange={(next) => next !== value && void run(() => api.setAccountPool({ app: account.app, pool: account.pool, priority: next }), said[next]).then(onChanged)}
      />
      <span>{t.running.priorityLabel}</span>
    </div>
  );
}

/** What an account's line says about the order: its place when that is not the usual one, and whether the next task goes to it. */
function PriorityMarks({ accounts }: { accounts: Account[] }) {
  const { t } = useI18n();
  const same = accounts.every((entry) => entry.priority === accounts[0].priority) ? accounts[0].priority : undefined;
  return (
    <>
      {same !== undefined && <span className={`tag run-priority is-${same}`} title={same === 'first' ? t.running.priorityFirstTitle : t.running.priorityLastTitle}>{same === 'first' ? t.running.priorityFirst : t.running.priorityLast}</span>}
      {accounts.some((entry) => entry.next) && (
        <span className="tag run-next" title={accounts[0].order !== undefined ? `${t.running.nextTitle}\n${t.running.nextOrder(accounts[0].order.join(' > '))}` : t.running.nextTitle}>{t.running.nextTag}</span>
      )}
    </>
  );
}

/** One line of what is switched off: an account of the tool as a whole, or a single folder. */
interface UnusedItem {
  app: string;
  key: string;
  name: string;
  plan: string;
  /** Where it runs: a folder, how many folders, or that it has none yet. */
  detail: string;
  mono: boolean;
  tasks: number;
  accountKey?: string;
  pools: Account[];
}

/** The accounts that are switched off: one folded line, opened to switch one on again. */
function Unused({ items, onChanged }: { items: UnusedItem[]; onChanged: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <div className="run-unused">
      <div className="run-unused-head">
        <span className="muted small">{t.running.accountsUnused(items.length)}</span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.accountsUnusedAria} />
      </div>
      {open && (
        <ul className="run-accounts run-accounts-unused">
          {items.map((item) => (
            <li key={`${item.app}/${item.key}`} className="run-account">
              <div className="run-unused-line">
                <ProviderMark provider={PROVIDER_OF_APP[item.app] ?? item.app} size="sm" />
                <span className="run-account-name">
                  <strong>{item.name}</strong>
                  {item.plan !== '' && <span className="muted small run-account-plan">{item.plan}</span>}
                  {item.detail !== '' && <span className={`muted small ${item.mono ? 'mono' : 'run-account-plan'}`}>{item.detail}</span>}
                </span>
                <span className="muted small run-account-count">{item.tasks > 0 ? t.running.poolTasks(item.tasks) : ''}</span>
                <AccountUse app={item.app} accountKey={item.accountKey} accounts={item.pools} used={false} name={item.name} onChanged={onChanged} bare />
              </div>
            </li>
          ))}
        </ul>
      )}
      {open && <p className="muted small run-unused-hint">{t.running.accountUseHint}</p>}
    </div>
  );
}

/** How much of an account is left, as its vendor counts it: the figure, and for a quota window a bar with a mark where what is kept begins. */
function QuotaLeft({ account }: { account: RunningPool }) {
  const { t } = useI18n();
  const keep = account.reserve;
  if (account.quota !== undefined) {
    const left = account.quota.left_percent;
    const low = left <= Math.max(10, keep?.percent ?? 0);
    return (
      <>
        <span className={`small run-account-left ${low ? 'is-low' : ''}`} title={account.quota.told_at !== undefined ? t.running.quotaTold(formatFullTime(account.quota.told_at, t.dateLocale)) : undefined}>
          {t.running.accountLeft(left)}{account.quota.told_at !== undefined && '*'}
          {keep?.percent !== undefined && keep.percent > 0 && <span className="muted"> · {t.running.keepShort(`${keep.percent}%`)}</span>}
        </span>
        <Meter value={left / 100} mark={keep?.percent !== undefined ? keep.percent / 100 : undefined} tone={low ? 'warn' : 'ok'} />
      </>
    );
  }
  if (account.balance !== undefined) {
    return (
      <span className="small run-account-left">
        {t.running.accountBalance(account.balance)}
        {keep?.amount !== undefined && keep.amount > 0 && <span className="muted"> · {t.running.keepShort(keep.amount.toFixed(2))}</span>}
      </span>
    );
  }
  return null;
}

/** What stands at the end of an account's line: the one thing about it that matters most right now, and how much of it is left. */
function AccountState({ account, full }: { account: RunningPool; full: boolean }) {
  const { t } = useI18n();
  const over = account.limit !== null && (account.account_tasks ?? account.tasks) > account.limit;
  return account.dropped ? <span className="run-account-quota" title={t.running.droppedTitle}><Pill tone="warn">{t.running.droppedTag}</Pill></span>
    : account.out_of_quota_until !== undefined ? <Pill tone="danger">{t.running.accountOutUntil(formatTime(account.out_of_quota_until, t.dateLocale))}</Pill>
    : account.resting_until !== undefined ? <Pill tone="warn">{t.running.accountResting(formatTime(account.resting_until, t.dateLocale))}</Pill>
    : account.out_of_balance ? <span className="run-account-quota" title={t.running.balanceEmptyTitle}><Pill tone="danger">{t.running.balanceEmpty}</Pill><QuotaLeft account={account} /></span>
    : account.reserve?.reached ? <span className="run-account-quota" title={t.running.keepReachedTitle}><Pill tone="warn">{t.running.keepReached}</Pill><QuotaLeft account={account} /></span>
    : over ? <span className="run-account-quota" title={t.running.accountOverTitle}><Pill tone="danger">{t.running.accountOver}</Pill><QuotaLeft account={account} /></span>
    : full ? <span className="run-account-quota"><Pill tone="warn">{t.running.accountFull}</Pill><QuotaLeft account={account} /></span>
    : account.quota !== undefined || account.balance !== undefined ? <span className="run-account-quota"><QuotaLeft account={account} /></span>
    : account.own_limit ? <Pill tone="muted">{t.running.accountOwnLimit}</Pill>
    : null;
}

/** How many tasks run under an account, of how many it takes. */
function AccountLoad({ tasks, limit, full }: { tasks: number; limit: number | null; full: boolean }) {
  const { t } = useI18n();
  return (
    <span className={`run-account-load ${full ? 'is-full' : ''}`}>
      <span className="small run-account-count">{limit === null ? t.running.poolTasks(tasks) : t.running.poolTasksOf(tasks, limit)}</span>
      {limit !== null && <Meter value={tasks / limit} tone={tasks > limit ? 'danger' : full ? 'warn' : tasks > 0 ? 'ink' : 'muted'} />}
    </span>
  );
}

/** One account that runs under several folders: said in one line, its folders behind "...". */
function AccountGroup({ group, perAccount, keep, onChanged }: { group: Account[]; perAccount: number | null; keep: RunningLoad['quota_reserve']; onChanged: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const first = group[0];
  const shown = first.account ?? first.account_key ?? first.pool;
  const plan = planOf(shown, first.plan);
  const tasks = first.account_tasks ?? group.reduce((sum, entry) => sum + entry.tasks, 0);
  const full = group.every((entry) => entry.room === 0 && entry.resting_until === undefined && entry.out_of_quota_until === undefined && !entry.reserve?.reached && !entry.out_of_balance);
  const names = group.map((entry) => (entry.pool === 'default' ? t.running.poolDefault : entry.pool)).join(' · ');
  const linked = [
    first.plan,
    first.quota !== undefined ? `${t.running.accountLeft(first.quota.left_percent)}${first.quota.resets_at ? ` · ${t.running.accountResets(formatFullTime(first.quota.resets_at, t.dateLocale))}` : ''}` : undefined,
    first.balance !== undefined ? t.running.accountBalance(first.balance) : undefined,
    first.weight !== undefined ? t.running.weightShort(first.weight) : undefined,
  ].filter((part): part is string => part !== undefined && part !== '');
  return (
    <li className={`run-account ${open ? 'is-open' : ''}`}>
      <div className="run-account-line">
        <ProviderMark provider={PROVIDER_OF_APP[first.app] ?? first.app} size="sm" />
        <div className="run-account-id">
          <span className="run-account-name">
            <strong>{shown}</strong>
            {group.some((entry) => entry.pool === 'default') && <span className="tag run-main" title={t.running.mainTitle}>{t.running.mainTag}</span>}
            <PriorityMarks accounts={group} />
          </span>
          <span className="run-account-sub">
            {plan !== '' && <span className="run-account-plan">{plan}</span>}
            <span className="run-account-folders">{t.running.accountFolders(group.filter((entry) => entry.pool !== 'default').length)}</span>
            <span className="mono run-account-where" title={names}>{names}</span>
          </span>
        </div>
        <AccountLoad tasks={tasks} limit={first.limit} full={full} />
        <span className="run-account-state"><AccountState account={group.find((entry) => entry.out_of_quota_until !== undefined) ?? first} full={full} /></span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.accountEditAria(shown)} />
      </div>
      {open && (
        <div className="run-account-panel">
          {linked.length > 0 && <p className="muted small run-account-linked">{linked.join(' · ')}</p>}
          <div className="run-account-controls">
            <AccountUse app={first.app} accountKey={first.account_key} accounts={group} used name={shown} onChanged={onChanged} />
          </div>
          <ul className="run-accounts run-accounts-nested">
            {group.map((entry) => <AccountRow key={entry.pool} account={entry} perAccount={perAccount} keep={keep} onChanged={onChanged} folder />)}
          </ul>
        </div>
      )}
    </li>
  );
}

function AccountRow({ account, perAccount, keep, onChanged, folder = false }: { account: Account; perAccount: number | null; keep: RunningLoad['quota_reserve']; onChanged: () => void; folder?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const name = account.pool === 'default' ? t.running.poolDefault : account.pool;
  // Inside its account's group a folder goes by its own name.
  const shown = folder ? (account.label ?? name) : accountName(account, t);
  const plan = folder || account.account === undefined ? '' : planOf(shown, account.plan);
  const out = account.out_of_quota_until !== undefined;
  const full = account.room === 0 && account.resting_until === undefined && !out && !account.reserve?.reached && !account.out_of_balance && !account.dropped;
  // Where it is started from, as written down; the usual account of an application whose accounts a tool manages says when nobody said whose it is.
  const written = account.workdir ?? account.home ?? account.note;
  const unsaid = written === undefined && !folder && account.pool === 'default' && account.account === undefined && (account.tool?.length ?? 0) > 0;
  // What the multi-account tool says, in one line: who, which plan, how much is left and until when, and who shares it.
  const linked = [
    account.account,
    account.plan,
    account.quota !== undefined ? `${t.running.accountLeft(account.quota.left_percent)}${account.quota.resets_at ? ` · ${t.running.accountResets(formatFullTime(account.quota.resets_at, t.dateLocale))}` : ''}${account.quota.told_at !== undefined ? ` · ${t.running.quotaTold(formatFullTime(account.quota.told_at, t.dateLocale))}` : ''}` : undefined,
    account.weight !== undefined ? t.running.weightShort(account.weight) : undefined,
    account.balance !== undefined ? t.running.accountBalance(account.balance) : undefined,
    account.shares_account_with !== undefined ? t.running.accountShared(account.shares_account_with.join(', ')) : undefined,
  ].filter((part): part is string => part !== undefined && part !== '');
  return (
    <li className={`run-account ${open ? 'is-open' : ''}`}>
      <div className="run-account-line">
        <ProviderMark provider={PROVIDER_OF_APP[account.app] ?? account.app} size="sm" />
        <div className="run-account-id">
          <span className="run-account-name">
            <strong>{shown}</strong>
            {account.pool === 'default' && <span className="tag run-main" title={t.running.mainTitle}>{t.running.mainTag}</span>}
            <PriorityMarks accounts={[account]} />
          </span>
          <span className="run-account-sub">
            {plan !== '' && <span className="run-account-plan">{plan}</span>}
            {shown !== name && account.pool !== 'default' && <span className="mono" title={t.running.poolTitle(account.pool)}>{name}</span>}
            {unsaid
              ? <span className="run-account-where">{t.running.mainUnset}</span>
              : written !== undefined && <span className="mono run-account-where" title={account.workdir ?? account.home}>{written}</span>}
          </span>
        </div>
        <AccountLoad tasks={account.tasks} limit={account.limit} full={full} />
        <span className="run-account-state"><AccountState account={account} full={full} /></span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.accountEditAria(shown)} />
      </div>
      {open && (
        <div className="run-account-panel">
          {!folder && linked.length > 0 && <p className="muted small run-account-linked">{linked.join(' · ')}</p>}
          <div className="run-account-controls">
            <AccountUse app={account.app} accountKey={folder ? undefined : account.account_key} accounts={[account]} used name={shown} onChanged={onChanged} />
            <AccountPriority account={account} name={shown} onChanged={onChanged} />
          </div>
          <AccountForm
            account={account}
            perAccount={perAccount}
            keep={keep}
            onDone={() => {
              setOpen(false);
              onChanged();
            }}
          />
        </div>
      )}
    </li>
  );
}

/** An account the multi-account tool manages that has no folder here yet: listed as the tool lists it; nothing can be started under it. */
function SpareRow({ app, account, onChanged }: { app: string; account: ToolAccount; onChanged: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const plan = planOf(account.account, account.plan);
  const empty = account.quota !== undefined && account.quota.left_percent <= 0 && account.quota.resets_at !== null;
  return (
    <li className={`run-account ${open ? 'is-open' : ''}`}>
      <div className="run-account-line">
        <ProviderMark provider={PROVIDER_OF_APP[app] ?? app} size="sm" />
        <div className="run-account-id">
          <span className="run-account-name">
            <strong>{account.account}</strong>
          </span>
          <span className="run-account-sub">
            {plan !== '' && <span className="run-account-plan">{plan}</span>}
            {account.current && <span className="run-account-plan">{t.running.aMainCurrent}</span>}
            <span className="run-account-where">{t.running.spareWhere}</span>
          </span>
        </div>
        <span className="run-account-load" />
        <span className="run-account-state">
          {empty ? <Pill tone="danger">{t.running.accountOutUntil(formatTime(account.quota?.resets_at ?? '', t.dateLocale))}</Pill>
            : account.quota !== undefined || account.balance !== undefined ? <span className="run-account-quota"><QuotaLeft account={{ pool: '', tasks: 0, limit: null, room: null, quota: account.quota, balance: account.balance }} /></span>
            : null}
        </span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.accountEditAria(account.account)} />
      </div>
      {open && (
        <div className="run-account-panel">
          <div className="run-account-controls">
            <AccountUse app={app} accountKey={account.key} accounts={[]} used name={account.account} onChanged={onChanged} />
          </div>
          <div className="run-account-spare">
            <span className="muted small">{t.running.spareHint}</span>
            <ActionButton className="btn btn-quiet btn-sm" onAction={() => run(() => api.setAccountPool({ app, pool: 'default', main_account: account.key }), t.running.mainSet).then(onChanged)}>{t.running.setMain}</ActionButton>
          </div>
        </div>
      )}
    </li>
  );
}

/** How an account's balance went, as a small line: [unix seconds, units] points, oldest first. */
function Trend({ points, label }: { points: [number, number][]; label: string }) {
  const width = 88;
  const height = 22;
  const values = points.map((point) => point[1]);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const from = points[0][0];
  const span = Math.max(1, points[points.length - 1][0] - from);
  const path = points
    .map(([at, value], index) => `${index === 0 ? 'M' : 'L'}${(((at - from) / span) * (width - 2) + 1).toFixed(1)} ${(high === low ? height / 2 : height - 2 - ((value - low) / (high - low)) * (height - 4)).toFixed(1)}`)
    .join(' ');
  return (
    <svg className="run-colab-trend" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <title>{label}</title>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** One account of Colab: what it has and spends in one line; its runtimes behind "...". */
function ColabAccount({ account, runtimes }: { account: ColabAccountState; runtimes: ColabRuntime[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const count = account.runtimes ?? runtimes.length;
  const kinds = new Map<string, number>();
  for (const runtime of runtimes) {
    kinds.set(runtime.hardware, (kinds.get(runtime.hardware) ?? 0) + 1);
  }
  const hardware = [...kinds].sort((left, right) => right[1] - left[1]).map(([kind, times]) => (times > 1 ? t.running.colabTimes(kind, times) : kind)).join(' · ');
  const trend = account.trend !== undefined && account.trend.length > 1 ? account.trend : undefined;
  const spent = account.spent !== undefined && account.spent.units !== null && account.spent.hours !== null ? { units: account.spent.units, hours: account.spent.hours } : undefined;
  const now = Date.now();
  return (
    <li className={`run-account ${open ? 'is-open' : ''}`}>
      <div className="run-colab-line">
        <span className="run-account-name">
          <span className="tag">Colab</span>
          <strong>{account.account}</strong>
          {account.active && <span className="muted small run-account-plan">{t.running.colabActive}</span>}
        </span>
        <span className="run-colab-trend-cell">{trend !== undefined && <Trend points={trend} label={t.running.colabTrendAria((trend[trend.length - 1][0] - trend[0][0]) / 3600, trend[0][1], trend[trend.length - 1][1])} />}</span>
        <span className="small run-colab-rate">{account.per_hour !== null && account.per_hour > 0 ? t.running.colabRate(account.per_hour, account.hours_left ?? null) : <span className="muted">{t.running.colabIdle}</span>}</span>
        <span className="small run-colab-count" title={hardware}>
          {count > 0 ? t.running.colabRuntimes(count) : <span className="muted">{t.running.colabNoRuntimes}</span>}
          {hardware !== '' && <span className="muted mono"> · {hardware}</span>}
        </span>
        <span className="run-account-state">{account.balance !== null && <Pill tone={account.balance <= 0 ? 'danger' : account.balance < 20 ? 'warn' : 'muted'}>{t.running.colabUnitsOf(account.balance)}</Pill>}</span>
        {runtimes.length > 0 || spent !== undefined ? <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.colabRuntimesAria(account.account)} /> : <span />}
      </div>
      {open && (
        <ul className="run-colab-runtimes">
          {spent !== undefined && <li className="muted small">{t.running.colabSpent(spent.units, spent.hours)}</li>}
          {runtimes.map((runtime) => (
            <li key={runtime.endpoint}>
              <span className="tag">{runtime.hardware}{runtime.high_mem ? '+' : ''}</span>
              <span className="mono run-colab-name" title={runtime.endpoint}>{runtime.name}</span>
              <span className="muted small run-colab-facts">
                {[
                  runtime.region,
                  runtime.started_at !== null ? t.running.colabUp(t.running.duration(Math.max(0, Math.round((now - Date.parse(runtime.started_at)) / 1000)))) : null,
                  runtime.per_hour !== null ? t.running.colabPerHour(runtime.per_hour) : null,
                  runtime.spent !== undefined && runtime.spent !== null ? t.running.colabUsed(runtime.spent) : null,
                  runtime.auto_stop_at !== null ? t.running.colabAutoStop(formatTime(runtime.auto_stop_at, t.dateLocale)) : t.running.colabNoAutoStop,
                  runtime.managed ? t.running.colabManaged : null,
                  runtime.forwards > 0 ? t.running.colabForwards(runtime.forwards) : null,
                ].filter((part) => part !== null).join(' · ')}
              </span>
            </li>
          ))}
          {count > runtimes.length && <li className="muted small">{t.running.colabMore(count - runtimes.length)}</li>}
        </ul>
      )}
    </li>
  );
}

/** Google Colab on this computer, to manage by: totals, accounts, standing work, and who operated it lately. */
function Colab({ colab, onChanged }: { colab: ColabState; onChanged: () => void }) {
  const { api, data, run } = useConsole();
  const { t } = useI18n();
  const [showRecent, setShowRecent] = useState(false);
  // Asked first: whoever started the job counts on it going on.
  const [stopping, setStopping] = useState<ColabJob | null>(null);
  const mcpUrl = data.service.mcp_url;
  // The gateway is on another port: reachable from the machine the service runs on only.
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const state = colab.app.running !== true ? { tone: 'warn', text: t.running.colabNotRunning }
    : colab.app.control !== 'on' ? { tone: 'warn', text: t.running.colabControlOff }
    // Read-only is what the app said; where it could not tell yet, the next reading does.
    : colab.app.changes === 'off' ? { tone: 'muted', text: t.running.colabChangesOff }
    : { tone: 'ok', text: t.running.colabReady };
  const jobs = colab.jobs ?? [];
  const accounts = colab.accounts ?? [];
  const runtimes = colab.runtimes ?? [];
  const recent = [...(colab.recent ?? [])].reverse();
  const going = (job: ColabJob) => job.state === 'waiting' || job.state === 'trying';
  const kinds = new Map<string, number>();
  for (const runtime of runtimes) {
    kinds.set(runtime.hardware, (kinds.get(runtime.hardware) ?? 0) + 1);
  }
  const hardware = [...kinds].sort((left, right) => right[1] - left[1]).map(([kind, times]) => (times > 1 ? t.running.colabTimes(kind, times) : kind)).join(' · ');
  // What all accounts spent over the time the app has readings of (the longest of them).
  const spends = accounts.flatMap((account) => (account.spent !== undefined && account.spent.units !== null && account.spent.hours !== null ? [{ units: account.spent.units, hours: account.spent.hours }] : []));
  const spentHours = Math.max(0, ...spends.map((spend) => spend.hours));
  const units = colab.units;
  return (
    <section className="run-section">
      <div className="run-section-head">
        <h2>{t.running.colabTitle}</h2>
        <div className="run-accounts-tools">
          <Pill tone={state.tone}>{state.text}</Pill>
          {local && colab.app.running !== true && <ActionButton className="btn btn-quiet btn-sm" onAction={() => run(() => api.colabPlayground(mcpUrl, true), t.running.colabOpened).then(onChanged)}>{t.running.colabOpen}</ActionButton>}
          <span className="run-switch">
            {t.running.colabSessions}
            <Switch checked={colab.sessions_may_use} label={t.running.colabSessions} onChange={(next) => run(() => api.setColabSessions(next), next ? t.running.colabSessionsOn : t.running.colabSessionsOff).then(onChanged)} />
          </span>
        </div>
      </div>
      {units !== undefined && units.balance !== null && (
        <dl className="run-colab-stats">
          <div><dt>{t.running.colabBalance}</dt><dd>{units.balance.toFixed(1)} <span className="muted small">{t.running.colabUnit}</span></dd></div>
          <div><dt>{t.running.colabBurn}</dt><dd>{units.per_hour !== null ? units.per_hour.toFixed(1) : '-'}</dd></div>
          <div><dt>{t.running.colabLeft}</dt><dd>{units.hours_left !== null ? t.running.colabHours(units.hours_left) : '-'}</dd></div>
          <div><dt>{t.running.colabCount}</dt><dd>{colab.runtimes_total ?? runtimes.length}{hardware !== '' && <span className="muted small mono" title={hardware}> {hardware}</span>}</dd></div>
          {spends.length > 0 && spentHours > 0 && <div><dt>{t.running.colabSpentLabel(spentHours)}</dt><dd>{spends.reduce((sum, spend) => sum + spend.units, 0).toFixed(1)}</dd></div>}
        </dl>
      )}
      {accounts.length > 0 && (
        <div className="run-card">
          <ul className="run-accounts">
            {accounts.map((account) => <ColabAccount key={account.id} account={account} runtimes={runtimes.filter((runtime) => runtime.account === account.id)} />)}
          </ul>
        </div>
      )}
      {jobs.length > 0 && (
        <ul className="run-colab-jobs" aria-label={t.running.colabJobs}>
          {jobs.map((job) => (
            <li key={job.id} className={going(job) ? '' : 'is-over'} title={job.last?.note ?? job.last?.code}>
              <strong>{job.kind === 'grab' ? t.running.colabGrab((job.hardware ?? []).join(' / '), job.name ?? '') : job.kind === 'auth' ? t.running.colabAuth(job.what ?? '', job.runtime ?? '', job.mode) : t.running.colabKeep(job.runtime ?? '')}</strong>
              <span className="muted small run-colab-facts">
                {job.kind === 'auth' ? t.running.colabAuthBy(job.by ?? '-', formatTime(job.started_at, t.dateLocale)) : t.running.colabJobBy(job.by ?? '-', job.attempts, formatTime(job.until, t.dateLocale))}
                {(going(job) || job.kind === 'auth') && job.last !== undefined ? ` · ${job.last.code}` : ''}
              </span>
              <Pill tone={job.state === 'got' ? 'ok' : going(job) ? 'muted' : job.state === 'failed' || job.state === 'ended' || job.state === 'needs_user' ? 'danger' : 'warn'}>
                {(job.kind === 'auth' ? t.running.colabAuthState[job.state] : undefined) ?? t.running.colabJobState[job.state] ?? job.state}
              </Pill>
              {going(job) && local ? <ActionButton className="btn btn-quiet btn-sm" onAction={() => setStopping(job)}>{t.running.colabJobStop}</ActionButton> : <span />}
            </li>
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <div className="run-colab-recent">
          <div className="run-colab-recent-head">
            <span className="muted small">{t.running.colabRecent(recent.length)}</span>
            <MoreButton open={showRecent} onToggle={() => setShowRecent((value) => !value)} label={t.running.colabRecentAria} />
          </div>
          {showRecent && (
            <ul>
              {recent.map((entry, index) => (
                <li key={`${entry.at}-${index}`}>
                  <span className="muted small">{formatTime(entry.at, t.dateLocale)}</span>
                  <span className="mono small">{entry.tool.replace(/^colab_call:/, '').replace(':', ' ')}</span>
                  <span className="muted small run-colab-facts">{[entry.by, entry.detail].filter((part) => part !== undefined && part !== '').join(' · ')}</span>
                  {entry.ok ? <span /> : <Pill tone="danger">{entry.code ?? t.running.colabRefused}</Pill>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="muted small run-note">{colab.app.next_step ?? t.running.colabHint}</p>
      {stopping !== null && mcpUrl !== undefined && (
        <ConfirmDialog
          title={t.running.colabJobStopTitle}
          message={stopping.kind === 'grab' ? t.running.colabJobStopGrab((stopping.hardware ?? []).join(' / ')) : stopping.kind === 'auth' ? t.running.colabJobStopAuth(stopping.runtime ?? '') : t.running.colabJobStopKeep(stopping.runtime ?? '')}
          confirmLabel={t.running.colabJobStop}
          onClose={() => setStopping(null)}
          onConfirm={() => run(() => api.stopColabJob(mcpUrl, stopping.id), t.running.colabJobStopped).then(onChanged)}
        />
      )}
    </section>
  );
}

/** The accounts tasks run under: what is in force for each, and what is written down about how it is started. */
function Accounts({ load, onChanged }: { load: RunningLoad; onChanged: () => void }) {
  const { api, run } = useConsole();
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // One row per account: folders that run under the same account are one, the usual account of each application first.
  const everything: Account[][] = load.applications.map((entry) => entry.pools.map((pool) => ({ ...pool, app: entry.app, tool: entry.tool_accounts, main: entry.main_account ?? null, next: load.start_with !== undefined ? load.start_with !== null && load.start_with.app === entry.app && load.start_with.pool === pool.pool : entry.start_under === pool.pool, order: entry.start_order?.map((name) => { const found = entry.pools.find((other) => other.pool === name); return found === undefined ? name : accountName(found, t); }) })));
  const accounts: Account[][] = everything.flatMap((pools) => byAccount(pools.filter((pool) => !pool.off)));
  // Switched off: out of the list, in one folded line below it. An account of the tool that
  // is off as a whole is one line, whatever folders it has; a single folder is one of its own.
  const unused: UnusedItem[] = load.applications.flatMap((entry, index) => {
    const whole = (entry.tool_accounts ?? []).filter((known) => known.off);
    const keys = new Set(whole.map((known) => known.key));
    return [
      ...whole.map((known): UnusedItem => {
        const own = everything[index].filter((pool) => pool.account_key === known.key);
        const folders = own.filter((pool) => pool.pool !== 'default');
        return {
          app: entry.app,
          key: `tool/${known.key}`,
          name: known.account,
          plan: planOf(known.account, known.plan),
          detail: folders.length === 1 ? folders[0].pool : folders.length > 1 ? t.running.accountFolders(folders.length) : own.length > 0 ? t.running.poolDefault : t.running.spareWhere,
          mono: folders.length === 1,
          tasks: own.reduce((sum, pool) => sum + pool.tasks, 0),
          accountKey: known.key,
          pools: own,
        };
      }),
      ...everything[index].filter((pool) => pool.off && (pool.account_key === undefined || !keys.has(pool.account_key))).map((pool): UnusedItem => {
        const folder = pool.pool === 'default' ? t.running.poolDefault : pool.pool;
        const name = accountName(pool, t);
        return { app: entry.app, key: pool.pool, name, plan: '', detail: name === folder ? '' : folder, mono: pool.pool !== 'default', tasks: pool.tasks, pools: [pool] };
      }),
    ].sort((one, other) => one.name.localeCompare(other.name) || Number(one.pools.length === 0) - Number(other.pools.length === 0));
  });
  // Accounts the tool manages that no folder here runs under (the usual account included): listed as the tool lists them.
  const spare: ToolAccount[][] = load.applications.map((entry) => (entry.tool_accounts ?? []).filter((known) => !known.off && !entry.pools.some((pool) => pool.account_key === known.key)));
  const listed = accounts.length + spare.reduce((sum, entries) => sum + entries.length, 0);
  return (
    <section className="run-section">
      <div className="run-section-head">
        <h2>{t.running.accountsTitle} <span className="muted small">{listed}</span></h2>
        <div className="run-accounts-tools">
          {load.accounts_adjusted && <button type="button" className="btn btn-quiet btn-sm" onClick={() => setRestoring(true)}>{t.running.accountsRestore}</button>}
          {restoring && (
            <ConfirmDialog
              title={t.running.accountsRestore}
              message={t.running.accountsRestoreMessage}
              confirmLabel={t.running.accountsRestore}
              onClose={() => setRestoring(false)}
              onConfirm={() => run(() => api.restoreAccountPools(), t.running.accountsRestored).then(() => {
                setRestoring(false);
                onChanged();
              })}
            />
          )}
          <span className="run-switch">
            {t.running.agentsAdjust}
            <Switch checked={load.accounts_adjustable} label={t.running.agentsAdjust} onChange={(next) => run(() => api.setAgentsAdjust(next), next ? t.running.agentsAdjustOn : t.running.agentsAdjustOff).then(onChanged)} />
          </span>
          <button type="button" className={`btn btn-quiet btn-icon ${adding ? 'is-open' : ''}`} aria-expanded={adding} aria-label={t.running.accountAdd} title={t.running.accountAdd} onClick={() => setAdding((value) => !value)}>
            <Icon name="plus" size={16} />
          </button>
        </div>
      </div>
      <div className="run-card">
      {listed === 0 ? (
        unused.length === 0 && <p className="muted run-empty">{t.running.accountsEmpty}</p>
      ) : (
        <ul className="run-accounts">
          {load.applications.flatMap((entry, index) => [
            // In the order they are used in; within one place the usual account first, after it by name, so that
            // two accounts of one name stand together, the one with folders first.
            ...byAccount(everything[index].filter((pool) => !pool.off)).map((group) => ({
              rank: Math.min(...group.map(rankOf)),
              usual: group.some((pool) => pool.pool === 'default'),
              name: group[0].account ?? accountName(group[0], t),
              spare: false,
              row: group.length === 1
                ? <AccountRow key={`${group[0].app}/${group[0].pool}`} account={group[0]} perAccount={load.per_account_limit} keep={load.quota_reserve ?? null} onChanged={onChanged} />
                : <AccountGroup key={`${group[0].app}/${group[0].account_key}`} group={group} perAccount={load.per_account_limit} keep={load.quota_reserve ?? null} onChanged={onChanged} />,
            })),
            ...spare[index].map((account) => ({ rank: RANK.normal as number, usual: false, name: account.account, spare: true, row: <SpareRow key={`${entry.app}/tool/${account.key}`} app={entry.app} account={account} onChanged={onChanged} /> })),
          ].sort((one, other) => one.rank - other.rank || Number(other.usual) - Number(one.usual) || one.name.localeCompare(other.name) || Number(one.spare) - Number(other.spare)).map((item) => item.row))}
        </ul>
      )}
      {unused.length > 0 && <Unused items={unused} onChanged={onChanged} />}
      {adding && (
        <div className="run-account-new">
          <AccountForm
            account={null}
            perAccount={load.per_account_limit}
            keep={load.quota_reserve ?? null}
            onDone={() => {
              setAdding(false);
              onChanged();
            }}
          />
        </div>
      )}
      </div>
      <p className="muted small run-note">
        {t.running.accountsHint}
        {load.link && (load.link.problem !== null
          ? <span className="run-link-problem"> {t.running.linkProblem(SOURCE_NAME[load.link.source] ?? load.link.source, load.link.problem)}</span>
          : load.link.accounts > 0 && <> {t.running.linkNote(SOURCE_NAME[load.link.source] ?? load.link.source, formatFullTime(load.link.read_at, t.dateLocale).split(' ').at(-1) ?? '')}</>)}
      </p>
    </section>
  );
}

/** Who started a process, in a few words. */
function OpenerChip({ process }: { process: RunningProcess }) {
  const { t } = useI18n();
  const opener = process.opener;
  if (opener.type === 'window') {
    const provider = opener.window?.provider ?? PROVIDER_OF_APP[opener.app ?? ''] ?? null;
    return (
      <span className="run-opener" title={t.running.openedByWindow(APP_NAME[opener.app ?? ''] ?? opener.app ?? '')}>
        <ProviderMark provider={provider} size="sm" />
        {opener.window ? <span className="mono">{opener.window.name}</span> : <span className="muted">{t.running.unregistered}</span>}
      </span>
    );
  }
  const label =
    opener.type === 'agora' ? t.running.openerAgora
    : opener.type === 'app' ? t.running.openerApp(opener.name ?? '')
    : opener.type === 'terminal' ? t.running.openerTerminal(opener.name ?? '')
    : opener.type === 'desktop' ? t.running.openerDesktop
    : opener.type === 'process' ? t.running.openerProcess(APP_NAME[opener.app ?? ''] ?? opener.app ?? '', opener.pid ?? 0)
    : t.running.openerUnknown(opener.name ?? '');
  return <span className="run-opener run-opener-plain">{label}</span>;
}

function ProcessRow({ process, now, onChanged }: { process: RunningProcess; now: number; onChanged: () => void }) {
  const { t } = useI18n();
  const { api, data, run } = useConsole();
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const mcpUrl = data.service.mcp_url;
  // The gateway is on another port: reachable from the machine the service runs on only.
  const local = mcpUrl !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  // A conversation of a desktop app is closed in that app.
  const stoppable = process.role !== 'session';
  const activity = process.activity;
  const age = process.started_at === null ? null : Math.max(0, Math.round((now - Date.parse(process.started_at)) / 1000));
  const state =
    activity.state === 'working' ? t.running.acWorking
    : activity.state === 'new' ? t.running.acNew
    : activity.state === 'waiting' ? t.running.acWaiting
    : activity.state === 'quiet' ? t.running.acQuiet(t.running.duration(activity.quiet_seconds))
    : t.running.acStalled(t.running.duration(activity.quiet_seconds));
  return (
    <li className={`run-row ${activity.state === 'stalled' ? 'is-stalled' : ''}`}>
      <div className="run-line">
        <span className="run-role">
          <span className="tag">{t.running.role[process.role] ?? process.role}</span>
          {process.pool !== null && <span className="tag run-pool" title={t.running.poolTitle(process.pool)}>{process.pool}</span>}
          {process.model !== null && <span className="muted small mono run-model" title={process.model}>{process.model}</span>}
        </span>
        <span className="mono small run-cwd" title={process.cwd ?? undefined}>{process.cwd ?? t.running.cwdUnknown}</span>
        <OpenerChip process={process} />
        <Pill tone={ACTIVITY_TONE[activity.state] ?? 'muted'}>{state}</Pill>
        <span className="muted small run-age">{age === null ? '—' : t.running.duration(age)}</span>
        <MoreButton open={open} onToggle={() => setOpen((value) => !value)} label={t.running.detailsAria(process.pid)} />
      </div>
      {open && (
        <dl className="facts run-facts">
          <div><dt>{t.running.fPid}</dt><dd className="mono">{process.pid}</dd></div>
          <div><dt>{t.running.fProgram}</dt><dd className="mono">{process.program}</dd></div>
          <div><dt>{t.running.fStarted}</dt><dd>{formatFullTime(process.started_at, t.dateLocale)}</dd></div>
          {process.window !== null && <div><dt>{t.running.fWindow}</dt><dd className="mono">{process.window.name}</dd></div>}
          <div><dt>{t.running.fAccount}</dt><dd className="mono">{process.pool ?? t.running.poolDefault}</dd></div>
          <div><dt>{t.running.fTree}</dt><dd>{activity.processes}</dd></div>
          <div><dt>{t.running.fCpu}</dt><dd>{t.running.duration(activity.cpu_seconds)}</dd></div>
          <div><dt>{t.running.fQuiet}</dt><dd>{t.running.duration(activity.quiet_seconds)}</dd></div>
          <div className="run-facts-wide"><dt>{t.running.fFolder}</dt><dd className="mono wrap">{process.cwd ?? '—'}</dd></div>
          {stoppable && (
            <div className="run-facts-wide run-facts-action">
              {local
                ? <ActionButton className="btn btn-destructive btn-sm" onAction={() => setStopping(true)}>{t.running.processStop}</ActionButton>
                : <span className="muted small">{t.running.processStopLocal}</span>}
            </div>
          )}
        </dl>
      )}
      {stopping && mcpUrl !== undefined && (
        <ConfirmDialog
          title={t.running.processStopTitle}
          message={t.running.processStopMessage(process.pid, [APP_NAME[process.app] ?? process.app, t.running.role[process.role] ?? process.role, process.pool].filter(Boolean).join(' · '))}
          confirmLabel={t.running.processStop}
          onClose={() => setStopping(false)}
          onConfirm={() => run(() => api.stopProcess(mcpUrl, process.pid, process.started_at), t.running.processStopped).then(onChanged)}
        />
      )}
    </li>
  );
}

export function RunningView() {
  const { api } = useConsole();
  const { t } = useI18n();
  const [view, setView] = useState<Running | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<RoleFilter>('all');
  const [now, setNow] = useState(Date.now());
  const busy = useRef(false);
  // A look that was asked for while another was on its way: taken up as soon as that one is
  // back, by whichever reader is current then. Without it the answer to something the
  // operator just changed would wait for the next round.
  const again = useRef(false);
  const reader = useRef<() => void>(() => undefined);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    let alive = true;
    const read = () => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      if (busy.current) {
        again.current = true;
        return;
      }
      busy.current = true;
      api.running()
        .then((next) => {
          if (alive) {
            setView(next);
            setFailed(false);
            setNow(Date.now());
          }
        }, () => alive && setFailed(true))
        .finally(() => {
          busy.current = false;
          if (again.current) {
            again.current = false;
            reader.current();
          }
        });
    };
    reader.current = read;
    read();
    const timer = window.setInterval(read, REFRESH_MS);
    document.addEventListener('visibilitychange', read);
    return () => {
      alive = false;
      reader.current = () => undefined;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [api, asked]);

  const processes = view?.processes ?? [];
  const byApp = useMemo(() => {
    const groups = new Map<string, RunningProcess[]>();
    for (const entry of processes) {
      groups.set(entry.app, [...(groups.get(entry.app) ?? []), entry]);
    }
    return groups;
  }, [processes]);

  if (view === null) {
    return (
      <main className="page sheet page-desk">
        <div className="page-inner">
          <header className="page-head">
            <div>
              <h1>{t.running.title}</h1>
              <p>{failed ? t.running.failed : t.running.loading}</p>
            </div>
          </header>
        </div>
      </main>
    );
  }

  // One card per connected application (its sessions taken together), and one for an
  // application that runs here without being connected.
  const merged = new Map<string, RunningSession>();
  for (const session of view.sessions) {
    const known = merged.get(session.agent_id);
    merged.set(session.agent_id, known === undefined ? session : {
      ...known,
      last_seen_at: [known.last_seen_at, session.last_seen_at].filter((value): value is string => value !== null).sort().at(-1) ?? null,
      // Out only when every session of the application is.
      out_of_quota: known.out_of_quota !== null && session.out_of_quota !== null ? known.out_of_quota : null,
      accounts_out_of_quota: [...(known.accounts_out_of_quota ?? []), ...(session.accounts_out_of_quota ?? [])],
      recent_failure: known.recent_failure ?? session.recent_failure,
      windows: { total: known.windows.total + session.windows.total, busy: known.windows.busy + session.windows.busy, watching: known.windows.watching + session.windows.watching, idle: known.windows.idle + session.windows.idle },
    });
  }
  const connected = [...merged.values()];
  const cards = [
    ...connected.map((session) => ({ key: session.agent_id, session: session as RunningSession | undefined, app: APP_OF_PROVIDER[session.provider] as string | undefined, provider: session.provider, name: session.display_name })),
    ...[...byApp.keys()].filter((app) => !connected.some((session) => APP_OF_PROVIDER[session.provider] === app)).map((app) => ({ key: app, session: undefined as RunningSession | undefined, app: app as string | undefined, provider: PROVIDER_OF_APP[app] ?? app, name: APP_NAME[app] ?? app })),
  ];
  const stalled = processes.filter((entry) => entry.activity.state === 'stalled').length;
  const problems = connected.filter((session) => session.out_of_quota !== null || session.recent_failure !== null).length;
  const windows = view.sessions.reduce((sum, session) => ({ total: sum.total + session.windows.total, busy: sum.busy + session.windows.busy }), { total: 0, busy: 0 });
  const count = (role: string) => processes.filter((entry) => entry.role === role).length;
  const shown = processes.filter((entry) => filter === 'all' || entry.role === filter);
  const groups = [...new Set(shown.map((entry) => entry.app))].map((app) => ({
    app,
    rows: shown.filter((entry) => entry.app === app).sort((left, right) => (ACTIVITY_ORDER[left.activity.state] ?? 9) - (ACTIVITY_ORDER[right.activity.state] ?? 9) || (right.started_at ?? '').localeCompare(left.started_at ?? '')),
  }));

  return (
    <main className="page sheet page-desk">
      <div className="page-inner run">
        <header className="page-head">
          <div>
            <h1>{t.running.title}</h1>
            <p>{t.running.subtitle}</p>
          </div>
          <span className={`muted small run-fresh ${failed ? 'is-failed' : ''}`}>{failed ? t.running.failed : t.running.updated(formatFullTime(view.scanned_at, t.dateLocale).split(' ').at(-1) ?? '')}</span>
        </header>

        <section className="viz-tiles" aria-label={t.running.tilesAria}>
          <div className={`viz-tile ${view.load.over_limit ? 'run-tile-alert' : ''}`}>
            <span className="viz-tile-label">{t.running.tileTasks}</span>
            <span className="viz-tile-value">{view.load.tasks.running}{view.load.tasks.limit !== null && <span className="run-of"> / {view.load.tasks.limit}</span>}</span>
            <span className="muted small">{view.load.over_limit ? t.running.tasksOver : view.load.tasks.room === null ? t.running.tasksNoLimit : view.load.tasks.room === 0 ? t.running.tasksFull : t.running.tasksRoom(view.load.tasks.room)}</span>
            {view.load.tasks.limit !== null && <Meter value={view.load.tasks.running / view.load.tasks.limit} tone={view.load.over_limit ? 'danger' : view.load.tasks.room === 0 ? 'warn' : 'accent'} />}
          </div>
          <div className="viz-tile">
            <span className="viz-tile-label">{t.running.tileWindows}</span>
            <span className="viz-tile-value">{windows.busy}<span className="run-of"> / {windows.total}</span></span>
            <span className="muted small">{t.running.tileWindowsDetail}</span>
            {windows.total > 0 && <Meter value={windows.busy / windows.total} tone="accent" />}
          </div>
          <div className={`viz-tile ${stalled > 0 ? 'run-tile-alert' : ''}`}>
            <span className="viz-tile-label">{t.running.tileStalled}</span>
            <span className="viz-tile-value">{stalled}</span>
            <span className="muted small">{t.running.tileStalledDetail}</span>
          </div>
          <div className={`viz-tile ${problems > 0 ? 'run-tile-alert' : ''}`}>
            <span className="viz-tile-label">{t.running.tileProblems}</span>
            <span className="viz-tile-value">{problems}</span>
            <span className="muted small">{t.running.tileProblemsDetail}</span>
          </div>
        </section>

        <Limits load={view.load} onChanged={() => setAsked((value) => value + 1)} />

        <section className="run-section">
          <h2>{t.running.appsTitle}</h2>
          <ul className="run-apps">
            {cards.map((card) => {
              const own = card.app === undefined ? [] : (byApp.get(card.app) ?? []);
              const pools = (view.load.applications.find((entry) => entry.app === card.app)?.pools ?? []).filter((pool) => !pool.off);
              const state = standing(card.session, own, pools, now, t);
              const quota = card.session?.out_of_quota ?? null;
              const seen = card.session?.last_seen_at ?? null;
              return (
                <li key={card.key} className="run-app">
                  <div className="run-app-head">
                    <ProviderMark provider={card.provider} />
                    <div>
                      <strong>{card.name}</strong>
                      <Pill tone={state.tone}>{state.label}</Pill>
                    </div>
                  </div>
                  <dl className="run-app-facts">
                    <div><dt>{t.running.appWindows}</dt><dd>{card.session === undefined ? '—' : t.running.appWindowsValue(card.session.windows.total, card.session.windows.busy)}</dd></div>
                    <div><dt>{t.running.appProcesses}</dt><dd>{own.length === 0 ? t.running.none : t.running.appProcessesValue(own.length, own.filter((entry) => entry.activity.state === 'working').length)}</dd></div>
                    {byAccount(pools).map((group) => {
                      const pool = group.find((entry) => entry.out_of_quota_until !== undefined) ?? group[0];
                      const tasks = pool.account_tasks ?? pool.tasks;
                      return (
                        <div key={pool.pool} className={pool.out_of_quota_until !== undefined ? 'run-pool-out' : group.every((entry) => entry.room === 0) ? 'run-pool-full' : ''} title={pool.out_of_balance ? t.running.balanceEmptyTitle : pool.reserve?.reached ? t.running.keepReachedTitle : undefined}>
                          <dt title={group.map((entry) => t.running.poolTitle(entry.pool)).join('\n')}>{group.length > 1 ? (pool.account ?? accountName(pool, t)) : accountName(pool, t)}</dt>
                          <dd>
                            {pool.out_of_quota_until !== undefined ? t.running.accountOut
                              : pool.resting_until !== undefined ? t.running.accountResting(formatTime(pool.resting_until, t.dateLocale))
                              : pool.out_of_balance ? t.running.balanceEmpty
                              : pool.dropped ? t.running.droppedTag
                              : pool.reserve?.reached ? t.running.keepReached
                              : <>{pool.limit === null ? t.running.poolTasks(tasks) : t.running.poolTasksOf(tasks, pool.limit)}{pool.quota !== undefined && <span className="muted"> · {t.running.accountLeft(pool.quota.left_percent)}</span>}</>}
                          </dd>
                        </div>
                      );
                    })}
                    <div><dt>{t.running.appSeen}</dt><dd>{card.session === undefined ? t.running.appNoSession : seen === null ? t.running.never : t.running.ago(t.running.duration(Math.max(0, Math.round((now - Date.parse(seen)) / 1000))))}</dd></div>
                  </dl>
                  {quota !== null && (
                    <p className={`run-app-issue ${withRoom(pools).length > 0 ? 'is-partial' : ''}`}>
                      <Icon name="alert" size={14} />
                      {pools.length > 1
                        ? t.running.issueQuotaAccount(quota.account === undefined || quota.account === 'default' ? t.running.poolDefault : quota.account, formatFullTime(quota.until, t.dateLocale), withRoom(pools).length)
                        : t.running.issueQuota(formatFullTime(quota.until, t.dateLocale))}
                    </p>
                  )}
                  {card.session?.recent_failure && (
                    <p className="run-app-issue" title={card.session.recent_failure.detail}>
                      <Icon name="alert" size={14} />
                      {t.running.issueFailure(card.session.recent_failure.count, formatFullTime(card.session.recent_failure.at, t.dateLocale).split(' ').at(-1) ?? '')}
                      <span className="run-app-issue-detail">{card.session.recent_failure.detail}</span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <Accounts load={view.load} onChanged={() => setAsked((value) => value + 1)} />

        {view.load.colab !== undefined && <Colab colab={view.load.colab} onChanged={() => setAsked((value) => value + 1)} />}

        <section className="run-section">
          <div className="run-section-head">
            <h2>{t.running.processesTitle} <span className="muted small">{t.running.tileProcessesDetail(count('job'), count('session'), count('terminal'))}</span></h2>
            <Segmented<RoleFilter>
              size="sm"
              label={t.running.filterAria}
              value={filter}
              onChange={setFilter}
              options={[
                { id: 'all', label: t.running.filterAll(processes.length) },
                { id: 'job', label: t.running.filterRole(t.running.role.job, count('job')) },
                { id: 'session', label: t.running.filterRole(t.running.role.session, count('session')) },
                { id: 'terminal', label: t.running.filterRole(t.running.role.terminal, count('terminal')) },
              ]}
            />
          </div>
          {!view.supported ? (
            <p className="muted">{t.running.unsupported}</p>
          ) : shown.length === 0 ? (
            <p className="muted run-empty">{t.running.empty}</p>
          ) : (
            groups.map((group) => (
              <div key={group.app} className="run-group">
                <div className="run-group-head">
                  <ProviderMark provider={PROVIDER_OF_APP[group.app] ?? group.app} size="sm" />
                  <strong>{APP_NAME[group.app] ?? group.app}</strong>
                  <span className="muted small">{group.rows.length}</span>
                </div>
                <div className="run-cols" aria-hidden="true">
                  <span>{t.running.colKind}</span>
                  <span>{t.running.colFolder}</span>
                  <span>{t.running.colOpener}</span>
                  <span>{t.running.colState}</span>
                  <span>{t.running.colAge}</span>
                  <span />
                </div>
                <ul className="run-list">
                  {group.rows.map((entry) => (
                    <ProcessRow key={`${entry.pid}-${entry.started_at}`} process={entry} now={now} onChanged={() => setAsked((value) => value + 1)} />
                  ))}
                </ul>
              </div>
            ))
          )}
          <p className="muted small run-note">
            {view.hidden.backend + view.hidden.helper + view.hidden.unreadable > 0 ? `${t.running.hidden(view.hidden.backend + view.hidden.helper + view.hidden.unreadable)} ` : ''}
            {t.running.note}
          </p>
        </section>
      </div>
    </main>
  );
}
