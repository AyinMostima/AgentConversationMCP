// Thunder Compute as one provider of the Cloud compute page: its tiles, its instances in the
// shared machine row, and snapshots and activity behind the chips at the foot of its card. Its
// token, limits and balance are set up in CloudSettings. The state comes from GET /connectors/thunder on the gateway; the page keeps
// the last answer and reads again every minute or on request.
import {
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
} from 'react';
import { ConfirmDialog, Dialog, explain, useConsole } from './App';
import {
  ApiError,
  type ThunderCatalogSpec,
  type ThunderCreateArgs,
  type ThunderInstance,
  type ThunderSandbox,
  type ThunderSnapshot,
  type ThunderState,
} from './api';
import {
  CloudFolds,
  CloudMachine,
  CloudMachineList,
  CloudMeter,
  CloudMix,
  CloudProvider,
  CloudSpark,
  CloudTile,
  CloudTime,
  type CloudFold,
  type CloudTone,
  useReadNow,
} from './CloudParts';
import {
  ActionButton,
  Icon,
  Pill,
  Segmented,
  formatFullTime,
  formatTime,
} from './format';
import { useI18n } from './i18n';

const NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

function money(value: number): string {
  return `$${value.toFixed(2)}`;
}
function shortTime(value: string | null): string {
  return value === null ? '-' : formatFullTime(value);
}
export function thunderError(error: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (error instanceof ApiError) {
    const known: Record<string, string> = {
      SETUP_INCOMPLETE: t.thunder.errorSetup,
      TOKEN_INVALID: t.thunder.tokenInvalid,
      THUNDER_LOCKED: t.thunder.errorLocked,
      THUNDER_BUSY: t.thunder.errorBusy,
      OVER_LIMIT: t.thunder.errorLimit,
      UNAVAILABLE: t.thunder.errorUnavailable,
      NAME_REQUIRED: t.thunder.errorNameRequired,
      NAME_TAKEN: t.thunder.errorNameTaken,
      UNKNOWN_INSTANCE: t.thunder.errorUnknownInstance,
      DRIVE_BUSY: t.thunder.errorDriveBusy,
      NOT_YOURS: t.thunder.errorNotYours,
      SSH_UNAVAILABLE: t.thunder.errorSshUnavailable,
      QUOTA_EXCEEDED: t.thunder.errorQuota,
    };
    if (error.code === 'THUNDER_REFUSED' || error.code === 'INVALID_ARGUMENT') {
      return error.message.trim() !== '' ? error.message : error.code === 'THUNDER_REFUSED' ? t.thunder.errorRefused : t.thunder.errorInvalid;
    }
    return known[error.code] ?? t.thunder.error(error.code);
  }
  return explain(error, t);
}

// Copy a command to the clipboard.
function CopyButton({
  value,
  label,
  copied,
  copiedLabel,
  onCopied,
}: {
  value: string;
  label: string;
  copied: boolean;
  copiedLabel: string;
  onCopied: () => void;
}) {
  const copy = () => {
    void navigator.clipboard.writeText(value).then(onCopied);
  };
  return (
    <button
      type="button"
      className="btn btn-quiet btn-sm"
      title={label}
      onClick={copy}
    >
      <Icon name="copy" size={14} />
      {copied ? copiedLabel : label}
    </button>
  );
}

const STATUS_WARN = ['RESTORING', 'CREATING', 'DELETING', 'PENDING', 'STOPPED', 'ERROR', 'FAILED'];

// Under a day of balance left at the current rate: the tile says so in amber.
const LOW_HOURS = 24;

// The balance tile: as read from Thunder, or, where the token may not see it, as the operator entered
// it in the settings less what AGORA records being spent.
function BalanceTile({ state }: { state: ThunderState }) {
  const { t } = useI18n();
  const { openSettings } = useConsole();
  const balance = state.balance ?? null;
  const go = (warn: boolean, text: string) => <button type="button" className={`cloud-fold-chip hpc-go ${warn ? 'is-warn' : ''}`} onClick={() => openSettings('cloud', 'thunder')}>{text}<Icon name="down" size={12} /></button>;
  if (balance === null) {
    return <CloudTile label={t.cloud.tileBalance} value={<span className="cloud-quiet">{'\u2014'}</span>} sub={t.cloud.balanceUnknown}>{go(false, t.hpc.balanceSet)}</CloudTile>;
  }

  const perHour = state.used.per_hour_usd ?? state.used.per_hour ?? 0;
  const gone = balance.estimate_usd <= 0;
  const alertAt = state.credit_alert !== null ? state.credit_alert.amount_cents / 100 : null;
  const low = !gone && ((balance.hours_left !== null && balance.hours_left < LOW_HOURS) || (alertAt !== null && balance.estimate_usd <= alertAt));
  const lasts = balance.hours_left === null ? null : balance.hours_left < 1 ? t.running.duration(Math.max(60, Math.round(balance.hours_left * 60) * 60)) : t.running.colabHours(balance.hours_left);
  return (
    <CloudTile
      label={t.cloud.tileBalance}
      value={money(Math.max(0, balance.estimate_usd))}
      sub={gone ? (balance.from === 'thunder' ? t.cloud.balanceGoneRead : t.cloud.balanceGone) : lasts !== null ? <span title={t.cloud.lastsShortTitle(lasts, `${money(perHour)}${t.cloud.perHourUnit}`)}>{t.cloud.lastsShort(lasts)}</span> : t.cloud.notSpending}
      alert={gone}
      warn={low}
    >
      <div className="cloud-balance-foot">
        {balance.trend.length >= 3 && <CloudSpark points={balance.trend.map((value, index) => [index * 3600, value] as [number, number])} label={t.cloud.balanceTrend(money(balance.trend[0]), money(balance.estimate_usd))} />}
        {state.portal?.state === 'signed_out' ? go(true, t.hpc.portalAgain) : gone && balance.from !== 'thunder' && go(true, t.hpc.balanceUpdate)}
      </div>
    </CloudTile>
  );
}

// The four figures every provider shows: spend rate, balance, machines, spend over a day.
function Tiles({ state }: { state: ThunderState }) {
  const { t } = useI18n();
  const balance = state.balance ?? null;
  const limits = state.settings.limits;
  const perHour = state.used.per_hour_usd ?? state.used.per_hour ?? 0;
  const spent = state.used.spent_24h_usd;
  // What went over the day, of what was there before it went.
  const before = balance !== null ? spent + Math.max(0, balance.estimate_usd) : 0;
  const share = before > 0 && spent > 0 ? t.cloud.shareOfBalance(Math.round((spent / before) * 100)) : undefined;

  return (
    <div className="cloud-tiles">
      <CloudTile
        label={t.cloud.tileRate}
        value={money(perHour)}
        of={t.cloud.perHourUnit}
        sub={t.cloud.capOf(`${money(limits.max_per_hour_usd)}${t.cloud.perHourUnit}`)}
        alert={perHour > limits.max_per_hour_usd}
      >
        <CloudMeter value={perHour} max={limits.max_per_hour_usd} label={t.cloud.meterOf(money(perHour), money(limits.max_per_hour_usd))} />
      </CloudTile>
      <BalanceTile state={state} />
      <CloudTile
        label={t.cloud.tileMachines}
        value={state.used.instances}
        of={`/ ${limits.max_instances ?? t.thunder.unlimited}`}
        sub={t.cloud.gpusOf(state.used.gpus, limits.max_gpus === null ? t.thunder.unlimited : String(limits.max_gpus))}
      >
        {state.instances.length > 0
          ? <CloudMix kinds={state.instances.map((instance) => instance.display || instance.spec)} />
          : limits.max_instances !== null && <CloudMeter value={state.used.instances} max={limits.max_instances} />}
      </CloudTile>
      <CloudTile
        label={t.cloud.tileSpent24}
        value={money(spent)}
        sub={state.credit_alert !== null ? t.cloud.creditAlertAt(money(state.credit_alert.amount_cents / 100)) : share}
      >
        {share !== undefined && <CloudMeter value={spent} max={before} tone="ink" label={share} />}
      </CloudTile>
    </div>
  );
}

// One instance in the shared machine row, with its details and dialogs.
function InstanceRow({
  instance,
  state,
  onRefresh,
  disabled,
}: {
  instance: ThunderInstance;
  state: ThunderState;
  onRefresh: () => Promise<void>;
  disabled?: boolean;
}) {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [force, setForce] = useState(false);
  const [driveBusy, setDriveBusy] = useState(false);
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [portInput, setPortInput] = useState<{ remove: boolean } | null>(null);
  const [portAction, setPortAction] = useState<{
    port: number;
    remove: boolean;
  } | null>(null);
  const [portValue, setPortValue] = useState('');
  const [copied, setCopied] = useState('');
  const ports = instance.http_ports ?? [];
  const action = async (work: () => Promise<unknown>, success?: string) => {
    try {
      await work();
      if (success) notify('ok', success);
      await onRefresh();
    } catch (error) {
      notify('danger', thunderError(error, t));
      if (error instanceof ApiError && error.code === 'DRIVE_BUSY')
        setDriveBusy(true);
      throw error;
    }
  };
  const copy = (value: string) => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(value);
      window.setTimeout(() => setCopied(''), 1500);
    });
  };
  const confirmDelete = async (): Promise<boolean | void> => {
    try {
      await action(() =>
        api.thunderDelete(data.service.mcp_url!, instance.key, force),
      );
      setDeleteOpen(false);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'DRIVE_BUSY')
        return false;
      throw error;
    }
  };
  const confirmPort = async () => {
    if (!portAction) return;
    await action(() =>
      api.thunderPorts(
        data.service.mcp_url!,
        instance.key,
        portAction.remove
          ? { remove: [portAction.port] }
          : { add: [portAction.port] },
      ),
    );
    setPortAction(null);
  };
  const owner =
    instance.by === 'operator'
      ? t.thunder.ownerYou
      : instance.by === 'elsewhere'
        ? t.thunder.ownerElsewhere
        : instance.by;
  // Idle and still charged: amber, with how long it has been so.
  const now = useReadNow();
  const idleAt = instance.idle_since === null ? NaN : Date.parse(instance.idle_since);
  const idle = instance.idle_since !== null;
  const idleText = Number.isFinite(idleAt) ? t.cloud.idleFor(t.running.duration(Math.max(0, Math.round((now - idleAt) / 1000)))) : t.cloud.idle;
  const guard = instance.protected;
  const unsent = instance.drive.state === 'unsent';
  const mounted = instance.drive.state !== 'none' && !unsent;
  const tone: CloudTone =
    instance.status === 'RUNNING'
      ? idle ? 'warn' : 'ok'
      : STATUS_WARN.includes(instance.status)
        ? 'warn'
        : 'muted';
  return (
    <CloudMachine
      tone={tone}
      status={instance.status || t.thunder.statusUnknown}
      name={instance.name}
      hardware={t.thunder.gpuCount(instance.display || instance.spec, instance.gpus)}
      note={
        mounted || unsent || idle || guard !== undefined ? (
          <>
            {mounted && t.thunder.driveMounted}
            {unsent && t.thunder.driveUnsent}
            {(mounted || unsent) && idle && ' \u00b7 '}
            {idle && <span className="cloud-left is-warn" title={t.cloud.idleSince(shortTime(instance.idle_since))}>{idleText}</span>}
            {(mounted || unsent || idle) && guard !== undefined && ' \u00b7 '}
            {guard !== undefined && <span title={guard.reason === '' ? guard.by : `${guard.by}: ${guard.reason}`}>{guard.until === null ? t.thunder.guarded : t.thunder.guardedUntil(formatTime(guard.until, t.dateLocale))}</span>}
          </>
        ) : undefined
      }
      cost={`~${money(instance.per_hour)}${t.cloud.perHourUnit}`}
      costNote={t.cloud.soFar(money(instance.spent_usd))}
      time={
        <CloudTime
          start={instance.created_at}
          end={instance.delete_at}
          noEnd={t.cloud.noAutoDelete}
          endTitle={instance.delete_at === null ? undefined : t.thunder.deleteAt(shortTime(instance.delete_at))}
        />
      }
      owner={owner}
      moreLabel={t.thunder.details}
      after={
        <>
          {snapshotOpen && (
            <SnapshotDialog
              instance={instance}
              state={state}
              onClose={() => setSnapshotOpen(false)}
              onCreated={async (name) => {
                await action(
                  () =>
                    api.thunderSnapshot(data.service.mcp_url!, instance.key, name),
                  t.thunder.created,
                );
                setSnapshotOpen(false);
              }}
            />
          )}
          {deleteOpen && (
            <DeleteDialog
              instance={instance}
              force={force}
              driveBusy={driveBusy}
              onForce={setForce}
              onClose={() => setDeleteOpen(false)}
              onConfirm={confirmDelete}
            />
          )}
          {portInput && (
            <PortsEditor
              remove={portInput.remove}
              value={portValue}
              ports={ports}
              onChange={setPortValue}
              onClose={() => setPortInput(null)}
              onSubmit={(port) => {
                setPortAction({ port, remove: portInput.remove });
                setPortInput(null);
              }}
            />
          )}
          {portAction && (
            <ConfirmDialog
              title={portAction.remove ? t.thunder.removePort : t.thunder.addPort}
              message={t.thunder.publicPortWarning}
              confirmLabel={
                portAction.remove ? t.thunder.removePort : t.thunder.addPort
              }
              onConfirm={confirmPort}
              onClose={() => setPortAction(null)}
            />
          )}
        </>
      }
    >
      <InstanceDetails
        instance={instance}
        disabled={disabled}
        copied={copied}
        onCopy={copy}
        onKeep={(hours) =>
          action(() =>
            api.thunderKeep(data.service.mcp_url!, instance.key, hours),
          )
        }
        onUnprotect={() => action(() => api.thunderUnprotect(data.service.mcp_url!, instance.key))}
        onSnapshot={() => setSnapshotOpen(true)}
        onDrive={(remote) =>
          action(() =>
            api.thunderDrive(data.service.mcp_url!, instance.key, {
              action: mounted ? 'unmount' : 'mount',
              remote: remote || instance.drive.remote,
              path: instance.drive.path,
            }),
          )
        }
        onDelete={() => {
          setForce(false);
          setDriveBusy(false);
          setDeleteOpen(true);
        }}
        onAddPort={() => {
          setPortValue('');
          setPortInput({ remove: false });
        }}
        onRemovePort={() => {
          setPortValue('');
          setPortInput({ remove: true });
        }}
        driveAvailable={
          state.setup.ssh.found &&
          state.setup.ssh.key &&
          state.setup.drive.state === 'ok'
        }
      />
    </CloudMachine>
  );
}

// Show instance metadata, ports, and action buttons.
function InstanceDetails({
  instance,
  disabled,
  copied,
  onCopy,
  onKeep,
  onUnprotect,
  onSnapshot,
  onDrive,
  onDelete,
  onAddPort,
  onRemovePort,
  driveAvailable,
}: {
  instance: ThunderInstance;
  disabled?: boolean;
  copied: string;
  onCopy: (value: string) => void;
  onKeep: (hours: number | null) => Promise<unknown>;
  onUnprotect: () => Promise<unknown>;
  onSnapshot: () => void;
  onDrive: (remote?: string) => Promise<unknown>;
  onDelete: () => void;
  onAddPort: () => void;
  onRemovePort: () => void;
  driveAvailable: boolean;
}) {
  const { t } = useI18n();
  const ports = instance.http_ports ?? [];
  // A Drive folder such as gdrive:work; required when the instance has no FUSE.
  const [folder, setFolder] = useState('');
  return (
    <div className="thunder-instance-detail">
      <div className="thunder-detail-grid">
        <span>
          {t.thunder.instanceId}
          <b>{instance.id}</b>
        </span>
        <span>
          {t.thunder.instanceUuid}
          <b className="mono">{instance.uuid}</b>
        </span>
        <span>
          {t.thunder.resources}
          <b>
            {instance.vcpus} {t.thunder.vcpus} · {instance.disk_gb} GB ·{' '}
            {instance.template}
          </b>
        </span>
        <span>
          {t.thunder.network}
          <b>
            {instance.ip ?? '-'}:{instance.port ?? '-'}
          </b>
        </span>
        <span>
          {t.thunder.reminder}
          <b>{shortTime(instance.remind_at)}</b>
        </span>
        <span>
          {t.thunder.idleSince}
          <b>{shortTime(instance.idle_since)}</b>
        </span>
        <span>
          {t.thunder.spentSoFar}
          <b>{money(instance.spent_usd)}</b>
        </span>
      </div>
      <div className="thunder-command">
        <span>{t.thunder.sshCommand}</span>
        <code>{instance.ssh ?? '-'}</code>
        {instance.ssh && (
          <CopyButton
            value={instance.ssh}
            label={t.thunder.copyCommand}
            copiedLabel={t.thunder.copiedCommand}
            copied={copied === instance.ssh}
            onCopied={() => onCopy(instance.ssh ?? '')}
          />
        )}
      </div>
      <div className="thunder-command">
        <span>{t.thunder.tnrCommand}</span>
        <code>{instance.tnr ?? `tnr connect ${instance.id}`}</code>
        {instance.tnr && (
          <CopyButton
            value={instance.tnr}
            label={t.thunder.copyCommand}
            copiedLabel={t.thunder.copiedCommand}
            copied={copied === instance.tnr}
            onCopied={() => onCopy(instance.tnr ?? '')}
          />
        )}
      </div>
      <div className="thunder-ports">
        <span>{t.thunder.httpPorts}</span>
        {ports.map((port) => (
          <a
            key={port}
            href={`https://${instance.uuid}-${port}.thundercompute.net`}
            target="_blank"
            rel="noreferrer"
          >
            {port}
          </a>
        ))}
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={onAddPort}
          disabled={disabled}
        >
          {t.thunder.addPort}
        </button>
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={onRemovePort}
          disabled={disabled || ports.length === 0}
        >
          {t.thunder.removePort}
        </button>
      </div>
      <div className="thunder-actions">
        <span className="muted">{t.thunder.keep}</span>
        <ActionButton
          className="btn btn-quiet btn-sm"
          disabled={disabled}
          onAction={() => onKeep(1)}
        >
          {t.thunder.keepOneHour}
        </ActionButton>
        <ActionButton
          className="btn btn-quiet btn-sm"
          disabled={disabled}
          onAction={() => onKeep(4)}
        >
          {t.thunder.keepFourHours}
        </ActionButton>
        <ActionButton
          className="btn btn-quiet btn-sm"
          disabled={disabled}
          onAction={() => onKeep(null)}
        >
          {t.thunder.keepUntilRemoved}
        </ActionButton>
        {instance.protected !== undefined && (
          <ActionButton
            className="btn btn-quiet btn-sm"
            disabled={disabled}
            title={instance.protected.reason === '' ? instance.protected.by : `${instance.protected.by}: ${instance.protected.reason}`}
            onAction={onUnprotect}
          >
            {t.thunder.unprotect}
          </ActionButton>
        )}
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={onSnapshot}
          disabled={disabled}
        >
          {t.thunder.snapshot}
        </button>
        {driveAvailable && instance.drive.state === 'none' && (
          <input
            className="thunder-drive-folder"
            value={folder}
            onChange={(event) => setFolder(event.target.value.trim())}
            placeholder={t.thunder.driveFolder}
            title={t.thunder.driveFolderHint}
            aria-label={t.thunder.driveFolderHint}
            disabled={disabled}
          />
        )}
        {driveAvailable && (
          <ActionButton
            className="btn btn-quiet btn-sm"
            onAction={() => onDrive(folder || undefined)}
            disabled={disabled}
          >
            {instance.drive.state === 'none' || instance.drive.state === 'unsent'
              ? t.thunder.driveMount
              : t.thunder.driveUnmount}
          </ActionButton>
        )}
        <button
          type="button"
          className="btn btn-destructive btn-sm"
          onClick={onDelete}
          disabled={disabled}
        >
          {t.thunder.deleteInstance}
        </button>
      </div>
    </div>
  );
}

// Create a named snapshot from an instance.
function SnapshotDialog({
  instance,
  state,
  onClose,
  onCreated,
}: {
  instance: ThunderInstance;
  state: ThunderState;
  onClose: () => void;
  onCreated: (name: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const cost = money(state.catalog.prices.snapshot_gb * instance.disk_gb);
  return (
    <Dialog title={t.thunder.snapshot} onClose={onClose}>
      <div className="form">
        <label className="field">
          <span>{t.thunder.snapshotName}</span>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <p className="muted">{t.thunder.snapshotStorageCost(cost)}</p>
        <div className="form-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {t.common.cancel}
          </button>
          <ActionButton
            className="btn btn-primary"
            disabled={name.trim() === ''}
            onAction={() => onCreated(name.trim())}
          >
            {t.thunder.create}
          </ActionButton>
        </div>
      </div>
    </Dialog>
  );
}

// Confirm destructive instance deletion and expose force after DRIVE_BUSY.
function DeleteDialog({
  instance,
  force,
  driveBusy,
  onForce,
  onClose,
  onConfirm,
}: {
  instance: ThunderInstance;
  force: boolean;
  driveBusy: boolean;
  onForce: (value: boolean) => void;
  onClose: () => void;
  onConfirm: () => Promise<unknown>;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      title={t.thunder.deleteTitle(instance.name)}
      message={t.thunder.deleteMessage(instance.name, money(instance.per_hour))}
      confirmLabel={t.thunder.deleteInstance}
      onConfirm={onConfirm}
      onClose={onClose}
      destructive
    >
      {instance.drive.state !== 'none' && !driveBusy && (
        <p className="muted small">{t.thunder.deleteDrains}</p>
      )}
      {driveBusy && (
        <label className="thunder-force">
          <span className="check">
            <input
              type="checkbox"
              checked={force}
              onChange={(event) => onForce(event.target.checked)}
            />
            <span className="check-box" aria-hidden="true">
              <Icon name="check" size={12} />
            </span>
          </span>
          <span>{t.thunder.forceDelete}</span>
        </label>
      )}
    </ConfirmDialog>
  );
}

// Edit one public HTTP port before confirmation.
function PortsEditor({
  remove,
  value,
  ports,
  onChange,
  onClose,
  onSubmit,
}: {
  remove: boolean;
  value: string;
  ports: number[];
  onChange: (value: string) => void;
  onClose: () => void;
  onSubmit: (port: number) => void;
}) {
  const { t } = useI18n();
  const port = Number(value);
  const valid =
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    (!remove || ports.includes(port));
  return (
    <Dialog
      title={remove ? t.thunder.removePort : t.thunder.addPort}
      onClose={onClose}
    >
      <div className="form">
        <label className="field">
          <span>{t.thunder.httpPorts}</span>
          <input
            type="number"
            min="1"
            max="65535"
            autoFocus
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
        <div className="form-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!valid}
            onClick={() => onSubmit(port)}
          >
            {remove ? t.thunder.removePort : t.thunder.addPort}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

// Group GPU counts by display name and VRAM.
function GpuPicker({
  specs,
  selected,
  onSelect,
}: {
  specs: ThunderCatalogSpec[];
  selected: string;
  onSelect: (spec: ThunderCatalogSpec) => void;
}) {
  const { t } = useI18n();
  const groups = useMemo(() => {
    const grouped = new Map<string, ThunderCatalogSpec[]>();
    specs.forEach((spec) => {
      const key = `${spec.display}|${spec.vram_gb}`;
      grouped.set(key, [...(grouped.get(key) ?? []), spec]);
    });
    return [...grouped.values()].map((group) =>
      [...group].sort((left, right) => left.gpus - right.gpus),
    );
  }, [specs]);
  return (
    <div className="thunder-gpu-groups">
      {groups.map((group) => {
        const first = group[0];
        const firstAvailable = group.find((entry) => entry.available);
        return (
          <div
            className={`thunder-gpu-group ${group.some((entry) => entry.spec === selected) ? 'is-selected' : ''}`}
            key={`${first.display}|${first.vram_gb}`}
          >
            <button
              type="button"
              className="thunder-gpu-group-title"
              disabled={firstAvailable === undefined}
              onClick={() => firstAvailable && onSelect(firstAvailable)}
            >
              <strong>{first.display}</strong>
              <span>{t.thunder.vram(first.vram_gb)}</span>
            </button>
            <div className="thunder-gpu-counts">
              {group.map((entry) => (
                <button
                  type="button"
                  key={entry.spec}
                  className={`thunder-gpu-chip ${entry.spec === selected ? 'is-selected' : ''}`}
                  disabled={!entry.available}
                  onClick={() => onSelect(entry)}
                >
                  x{entry.gpus}
                  <i className={entry.available ? 'is-available' : ''} />
                  {!entry.available && (
                    <span className="thunder-gpu-unavailable">
                      {t.thunder.unavailable}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Create a new instance from a GPU, template, or ready snapshot.
function NewInstanceDialog({
  state,
  onClose,
  onCreated,
}: {
  state: ThunderState;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const { api, data, notify } = useConsole();
  const { t } = useI18n();
  const first =
    state.catalog.specs.find((entry) => entry.available) ??
    state.catalog.specs[0];
  const [specKey, setSpecKey] = useState(first?.spec ?? '');
  const spec =
    state.catalog.specs.find((entry) => entry.spec === specKey) ?? first;
  const [vcpus, setVcpus] = useState(spec?.vcpus[0] ?? 0);
  const [disk, setDisk] = useState(spec?.disk_gb[0] ?? 0);
  const [choice, setChoice] = useState<'template' | 'snapshot'>('template');
  const [template, setTemplate] = useState(state.settings.defaults.template);
  const [snapshot, setSnapshot] = useState('');
  const [name, setName] = useState('');
  const [hours, setHours] = useState(
    state.settings.defaults.hours?.toString() ?? '',
  );
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (spec) {
      setVcpus(spec.vcpus[0]);
      setDisk((current) =>
        Math.max(spec.disk_gb[0], Math.min(current, spec.disk_gb[1])),
      );
    }
  }, [spec]);
  const readySnapshots = state.snapshots.filter(
    (entry) => entry.status === 'READY',
  );
  const selectedSnapshot = readySnapshots.find(
    (entry) => entry.id === snapshot,
  );
  useEffect(() => {
    if (choice === 'snapshot' && readySnapshots.length === 0) {
      setChoice('template');
      setSnapshot('');
    }
  }, [choice, readySnapshots.length]);
  const estimate = spec
    ? spec.per_hour +
      state.catalog.prices.additional_vcpus *
        Math.max(0, vcpus - spec.vcpus[0]) +
      state.catalog.prices.disk_gb * disk
    : 0;
  const usedPerHour = state.used.per_hour_usd ?? state.used.per_hour ?? 0;
  const warnings = [
    state.settings.limits.max_instances != null &&
    state.used.instances + 1 > state.settings.limits.max_instances
      ? t.thunder.warningInstances
      : null,
    state.settings.limits.max_gpus != null &&
    state.used.gpus + (spec?.gpus ?? 0) > state.settings.limits.max_gpus
      ? t.thunder.warningGpus
      : null,
    usedPerHour + estimate > state.settings.limits.max_per_hour_usd
      ? t.thunder.warningPerHour
      : null,
  ].filter((warning): warning is string => warning !== null);
  const validName = NAME_RULE.test(name);
  const canCreate =
    validName && (choice === 'template' || selectedSnapshot !== undefined);
  const args: ThunderCreateArgs = {
    name: name.trim(),
    gpu: spec?.spec,
    vcpus,
    disk_gb: disk,
    template: choice === 'template' ? template : undefined,
    snapshot: choice === 'snapshot' ? selectedSnapshot?.id : undefined,
    hours: hours.trim() === '' ? null : Number(hours),
    yes: true,
  };
  const create = async () => {
    setBusy(true);
    try {
      await api.thunderCreate(data.service.mcp_url!, args);
      notify('ok', t.thunder.created);
      await onCreated();
      onClose();
    } catch (error) {
      notify('danger', thunderError(error, t));
    } finally {
      setBusy(false);
    }
  };
  if (!spec) return null;
  const choices: { id: 'template' | 'snapshot'; label: string }[] = [
    { id: 'template', label: t.thunder.template },
  ];
  if (readySnapshots.length > 0)
    choices.push({ id: 'snapshot', label: t.thunder.fromSnapshot });
  const onDiskChange = (event: ChangeEvent<HTMLInputElement>) => {
    const value = Number(event.target.value);
    setDisk(value);
    if (selectedSnapshot && selectedSnapshot.gb > value) setSnapshot('');
  };
  const onChoiceChange = (value: 'template' | 'snapshot') => {
    setChoice(value);
    if (value === 'template') setSnapshot('');
  };
  return (
    <Dialog title={t.thunder.newTitle} wide onClose={onClose}>
      <div className="form thunder-create-form">
        <fieldset>
          <legend>{t.thunder.gpuPicker}</legend>
          <GpuPicker
            specs={state.catalog.specs}
            selected={spec.spec}
            onSelect={(entry) => setSpecKey(entry.spec)}
          />
        </fieldset>
        <label className="field">
          <span>{t.thunder.vcpus}</span>
          <Segmented
            options={spec.vcpus.map((value) => ({
              id: String(value),
              label: value,
            }))}
            value={String(vcpus)}
            onChange={(value) => setVcpus(Number(value))}
            label={t.thunder.vcpus}
          />
        </label>
        <label className="field">
          <span>
            {t.thunder.disk} ({disk} {t.thunder.diskUnit})
          </span>
          <input
            type="range"
            min={spec.disk_gb[0]}
            max={spec.disk_gb[1]}
            step={10}
            value={disk}
            onChange={onDiskChange}
          />
        </label>
        <Segmented
          options={choices}
          value={choice}
          onChange={onChoiceChange}
          label={t.thunder.template}
        />
        {choice === 'template' ? (
          <label className="field">
            <span>{t.thunder.template}</span>
            <select
              value={template}
              onChange={(event) => setTemplate(event.target.value)}
            >
              {state.catalog.templates.map((entry) => (
                <option key={entry.name} value={entry.name}>
                  {entry.display}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="field">
            <span>{t.thunder.fromSnapshot}</span>
            <select
              value={snapshot}
              onChange={(event) => setSnapshot(event.target.value)}
            >
              <option value="">{t.common.none}</option>
              {readySnapshots.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name} ({entry.gb} GB)
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span>{t.thunder.name}</span>
          <input
            value={name}
            placeholder={t.thunder.namePlaceholder}
            aria-invalid={name !== '' && !validName}
            onChange={(event) => setName(event.target.value)}
          />
          {name !== '' && !validName && (
            <small className="field-problem">{t.thunder.nameInvalid}</small>
          )}
        </label>
        <label className="field">
          <span>{t.thunder.autoDelete}</span>
          <input
            type="number"
            min="0.1"
            max="168"
            step="0.1"
            value={hours}
            placeholder={t.thunder.noAutoDelete}
            onChange={(event) => setHours(event.target.value)}
          />
        </label>
        <div className="thunder-estimate">
          <strong>{t.thunder.estimate(money(estimate))}</strong>
          <span>
            {t.thunder.roomAfter(
              state.room.instances - 1,
              state.room.gpus - spec.gpus,
              money(Math.max(0, state.room.per_hour_usd - estimate)),
            )}
          </span>
          {warnings.map((warning) => (
            <small className="thunder-warn" key={warning}>
              {warning}
            </small>
          ))}
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {t.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canCreate || busy}
            onClick={() => setConfirm(true)}
          >
            {t.thunder.reviewCreate}
          </button>
        </div>
      </div>
      {confirm && (
        <ConfirmDialog
          title={t.thunder.createSummary}
          message={t.thunder.createSummaryMessage(name, spec.display, spec.gpus, vcpus, disk, money(estimate))}
          confirmLabel={t.thunder.create}
          onConfirm={create}
          onClose={() => setConfirm(false)}
          destructive={false}
        />
      )}
    </Dialog>
  );
}

function SnapshotList({
  state,
  disabled,
  onDelete,
}: {
  state: ThunderState;
  disabled?: boolean;
  onDelete: (snapshot: ThunderSnapshot) => void;
}) {
  const { t } = useI18n();
  if (state.snapshots.length === 0)
    return <p className="cloud-fold-empty">{t.thunder.noSnapshots}</p>;
  return (
    <ul className="cloud-rows">
      {state.snapshots.map((snapshot) => (
        <li className="cloud-row" key={snapshot.id}>
          <strong>{snapshot.name}</strong>
          <span className="cloud-row-facts">
            {t.thunder.snapshotStatus(snapshot.status)} ·{' '}
            {t.thunder.snapshotSize(snapshot.gb)} · ~{money(snapshot.per_hour)}
            {t.cloud.perHourUnit} ·{' '}
            {t.thunder.snapshotCreated(shortTime(snapshot.created_at))}
          </span>
          <button
            type="button"
            className="btn btn-quiet btn-sm cloud-row-danger"
            disabled={disabled}
            onClick={() => onDelete(snapshot)}
          >
            {t.thunder.deleteInstance}
          </button>
        </li>
      ))}
    </ul>
  );
}

// Sandboxes and their stop controls.
function SandboxList({
  sandboxes,
  disabled,
  onStop,
}: {
  sandboxes: ThunderSandbox[];
  disabled?: boolean;
  onStop: (sandbox: ThunderSandbox) => void;
}) {
  const { t } = useI18n();
  return (
    <ul className="cloud-rows">
      {sandboxes.map((sandbox) => (
        <li className="cloud-row" key={sandbox.id}>
          <strong>{sandbox.name}</strong>
          <span className="cloud-row-facts">
            {sandbox.status}
            {sandbox.expires_at
              ? ` · ${t.thunder.expires(shortTime(sandbox.expires_at))}`
              : ''}
          </span>
          <button
            type="button"
            className="btn btn-quiet btn-sm cloud-row-danger"
            disabled={disabled}
            onClick={() => onStop(sandbox)}
          >
            {t.thunder.stopSandbox}
          </button>
        </li>
      ))}
    </ul>
  );
}

// What was asked of Thunder lately, newest first.
function ActivityList({ state }: { state: ThunderState }) {
  const { t } = useI18n();
  if (state.recent.length === 0)
    return <p className="cloud-fold-empty">{t.thunder.noActivity}</p>;
  return (
    <ul className="cloud-rows">
      {[...state.recent].sort((left, right) => right.at.localeCompare(left.at)).map((entry, index) => (
        <li className="cloud-row cloud-row-log" key={`${entry.at}-${index}`}>
          <span className="cloud-row-time">{shortTime(entry.at)}</span>
          <span className="mono">{entry.what}</span>
          <span className="cloud-row-facts">{entry.by}</span>
          {entry.ok ? (
            <span />
          ) : (
            <Pill tone="danger">{entry.code ?? t.thunder.activityFailed}</Pill>
          )}
        </li>
      ))}
    </ul>
  );
}

// Thunder Compute on the Cloud compute page. `state` null: not read yet, or not readable.
export function ThunderBlock({
  state,
  failed,
  onRefresh,
}: {
  state: ThunderState | null;
  failed: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { api, data, notify, openSettings } = useConsole();
  const { t } = useI18n();
  const [newOpen, setNewOpen] = useState(false);
  const [snapshotDelete, setSnapshotDelete] = useState<ThunderSnapshot | null>(
    null,
  );
  const [sandboxStop, setSandboxStop] = useState<ThunderSandbox | null>(null);
  // Asked for (after an action): says why when it fails. The timer stays quiet.
  const refresh = async () => {
    try {
      await onRefresh();
    } catch (error) {
      notify('danger', thunderError(error, t));
    }
  };
  if (state === null)
    return (
      <CloudProvider name={t.cloud.thunderName}>
        <p className="cloud-empty">
          {data.service.mcp_url === undefined
            ? t.cloud.thunderAbsent
            : failed
              ? t.thunder.failed
              : t.cloud.reading}
        </p>
      </CloudProvider>
    );
  const ready = state.setup.ready;
  const deleteSnapshot = async () => {
    if (!snapshotDelete) return;
    try {
      await api.thunderDeleteSnapshot(data.service.mcp_url!, snapshotDelete.id);
      notify('ok', t.thunder.deleteSnapshotTitle(snapshotDelete.name));
      await refresh();
    } catch (error) {
      notify('danger', thunderError(error, t));
    } finally {
      setSnapshotDelete(null);
    }
  };
  const stopSandbox = async () => {
    if (!sandboxStop) return;
    try {
      await api.thunderStopSandbox(data.service.mcp_url!, sandboxStop.id);
      await refresh();
    } catch (error) {
      notify('danger', thunderError(error, t));
    } finally {
      setSandboxStop(null);
    }
  };
  const sandboxes = state.sandboxes ?? [];
  const folds: CloudFold[] = [
    {
      id: 'snapshots',
      label: t.thunder.snapshotsTitle,
      count: state.snapshots.length,
      content: (
        <SnapshotList
          state={state}
          disabled={!ready}
          onDelete={setSnapshotDelete}
        />
      ),
    },
    ...(sandboxes.length > 0
      ? [
          {
            id: 'sandboxes',
            label: t.thunder.sandboxesTitle,
            count: sandboxes.length,
            content: (
              <SandboxList
                sandboxes={sandboxes}
                disabled={!ready}
                onStop={setSandboxStop}
              />
            ),
          },
        ]
      : []),
    {
      id: 'activity',
      label: t.thunder.activityTitle,
      count: state.recent.length,
      tone: state.recent.some((entry) => !entry.ok) ? 'warn' : undefined,
      content: <ActivityList state={state} />,
    },
  ];
  return (
    <CloudProvider
      name={t.cloud.thunderName}
      pill={
        <Pill tone={ready ? 'ok' : 'warn'}>
          {ready
            ? t.thunder.ready
            : t.thunder.setupIncomplete(Math.max(1, state.setup.missing.length))}
        </Pill>
      }
      tools={
        <>
          <button type="button" className="btn btn-quiet btn-sm hpc-icon" aria-label={t.cloud.thunderSettings} title={t.cloud.thunderSettings} onClick={() => openSettings('cloud', 'thunder')}><Icon name="sliders" size={15} /></button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!ready}
            onClick={() => setNewOpen(true)}
          >
            <Icon name="plus" size={14} />
            {t.thunder.newInstance}
          </button>
        </>
      }
    >
      {!ready && <div className="cloud-empty hpc-begin"><span>{t.thunder.errorSetup}</span><button type="button" className="btn btn-sm" onClick={() => openSettings('cloud', 'thunder')}>{t.cloud.goToSettings}</button></div>}
      <div className={ready ? undefined : 'cloud-gated'} aria-disabled={!ready}>
        <Tiles state={state} />
        {state.instances.length === 0 ? (
          <p className="cloud-empty">{t.thunder.noInstances}</p>
        ) : (
          <CloudMachineList>
            {state.instances.map((instance) => (
              <InstanceRow
                key={instance.key}
                instance={instance}
                state={state}
                onRefresh={refresh}
                disabled={!ready}
              />
            ))}
          </CloudMachineList>
        )}
      </div>
      <CloudFolds folds={folds} initial={null} />
      {newOpen && (
        <NewInstanceDialog
          state={state}
          onClose={() => setNewOpen(false)}
          onCreated={refresh}
        />
      )}
      {snapshotDelete && (
        <ConfirmDialog
          title={t.thunder.deleteSnapshotTitle(snapshotDelete.name)}
          message={t.thunder.deleteSnapshotMessage(snapshotDelete.name, snapshotDelete.gb)}
          confirmLabel={t.thunder.deleteInstance}
          onConfirm={deleteSnapshot}
          onClose={() => setSnapshotDelete(null)}
        />
      )}
      {sandboxStop && (
        <ConfirmDialog
          title={t.thunder.stopSandboxTitle(sandboxStop.name)}
          message={t.thunder.stopSandboxMessage(sandboxStop.name, sandboxStop.status)}
          confirmLabel={t.thunder.stopSandbox}
          onConfirm={stopSandbox}
          onClose={() => setSandboxStop(null)}
        />
      )}
    </CloudProvider>
  );
}
