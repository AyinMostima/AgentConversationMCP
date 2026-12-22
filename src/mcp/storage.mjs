// Where data is kept, in one view: the Backblaze B2 bucket, Google Drive, and the SJTU
// supercomputer's own disks. Each layer says what it knows (`b2.view`, `hpc.stores`); this puts
// it together with the limits each place has, for the console's Storage page and for sessions
// (b2_call stores). Nothing here reads a file or moves one.
import { PRICE_TB_MONTH_USD } from './b2.mjs';

/**
 * What each place allows, as its provider publishes it (read 2026-12-22). Settings of AGORA's
 * own (the login node's CPU budget, the relay's transfers) are added by the layers that hold them.
 */
export const LIMITS = Object.freeze({
  b2: {
    upload_per_day_gb: null, // no daily limit
    upload_usd: 0,
    storage_usd_tb_month: PRICE_TB_MONTH_USD,
    free_storage_gb: 10,
    free_egress_times_stored: 3,
    egress_usd_gb: 0.01,
    api_calls: 'free (classes A, B and C)',
    max_file_tb: 10,
    part_mb: [5, 5000],
    source: 'backblaze.com/cloud-storage/pricing',
  },
  drive: {
    upload_per_day_gb: 750, // each user, uploads and copies, within 24 hours
    max_file_tb: 5,
    at_limit: 'the file under way completes; later ones are refused until 24 hours have passed',
    source: 'support.google.com/a/answer/172541',
  },
});

const sum = (items) => ({ count: items.length, bytes: items.reduce((n, one) => n + Number(one.bytes ?? 0), 0) });

/**
 * `b2` is the bucket layer; `hpc()` gives the supercomputer layer or undefined (switched off);
 * `driveSetUp()` says whether Drive is set up when that layer cannot.
 */
export function startStorage({ b2, hpc, driveSetUp = async () => false }) {
  /** For the console: everything but the bucket's own panel, which the page reads from b2. */
  async function view({ fresh = false } = {}) {
    const layer = hpc();
    const stores = layer?.stores ? await layer.stores({ fresh }) : undefined;
    const bucket = b2.view({ uploads: 0 });
    return {
      at: new Date().toISOString(),
      rule: bucket.rule,
      b2: { state: bucket.state, bucket: bucket.bucket ?? null, counted_at: bucket.usage?.at ?? null, bytes: bucket.usage?.total.bytes ?? null, files: bucket.usage?.total.count ?? null, storage_usd_month: bucket.costs?.storage_usd_month ?? null, lent_keys: bucket.lent_keys?.length ?? 0 },
      drive: stores?.drive ?? { set_up: await driveSetUp().catch(() => false), about: null, cap: { state: 'unknown' } },
      hpc: { on: layer !== undefined, accounts: stores?.accounts ?? [], relay: stores?.relay ?? null, login_cpu: stores?.login_cpu ?? null },
      held: stores?.held ?? { open: 0, kept: sum([]), waiting: sum([]), items: [] },
      copies: stores?.copies ?? { running: 0, waiting: 0, items: [], resend_minutes: null },
      limits: LIMITS,
    };
  }
  /** For a session: the same, in a few lines. Never a key, never another session's paths. */
  async function brief() {
    const all = await view();
    const gb = (bytes) => (bytes === null || bytes === undefined ? null : Math.round(bytes / 1e7) / 100);
    return {
      rule: all.rule,
      b2: { state: all.b2.state, stored_gb: gb(all.b2.bytes), files: all.b2.files, upload_limit: 'none', usd_per_tb_month: LIMITS.b2.storage_usd_tb_month },
      drive: {
        set_up: all.drive.set_up, uploads: all.drive.cap.state, ...(all.drive.cap.since ? { refused_since: all.drive.cap.since } : {}),
        ...(all.drive.about?.free_bytes != null ? { free_gb: gb(all.drive.about.free_bytes) } : {}), ...(all.drive.about?.used_bytes != null ? { used_gb: gb(all.drive.about.used_bytes) } : {}),
        upload_limit_gb_per_day: LIMITS.drive.upload_per_day_gb, max_file_tb: LIMITS.drive.max_file_tb,
      },
      // The number of files is a limit of its own there: at it nothing more can be written, whatever room is left.
      hpc: all.hpc.accounts.map((one) => ({ at: one.place, used_gb: one.used_gb, limit_gb: one.limit_gb, ...(one.files != null ? { files: one.files } : {}), ...(one.max_files != null && one.files != null ? { max_files: one.max_files, files_left: Math.max(0, one.max_files - one.files) } : {}), kept_here_only: one.kept.count })),
      waiting_for_drive: { items: all.held.waiting.count, gb: gb(all.held.waiting.bytes), copies: all.copies.waiting },
      kept_on_hpc_only: { items: all.held.kept.count, gb: gb(all.held.kept.bytes) },
    };
  }
  return { view, brief };
}
