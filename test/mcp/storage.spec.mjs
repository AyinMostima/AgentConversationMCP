// Where data is kept, in one view: the bucket, Drive and the supercomputer's disks, with what
// each allows. The layers are stand-ins here; what is tested is what the page and a session get.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, startStorage } from '../../src/mcp/storage.mjs';

const GB = 1e9;
const bucket = (over = {}) => ({
  view: () => ({
    state: 'ok', bucket: 'labdata', rule: 'uploads go to B2 first',
    usage: { at: '2026-12-22T07:00:00.000Z', total: { bytes: 520 * GB, count: 64000 } },
    costs: { storage_usd_month: 3.61 },
    lent_keys: [{ id: 'k1', key: 'never shown' }],
    ...over,
  }),
});
const layer = () => ({
  stores: async ({ fresh }) => ({
    drive: { set_up: true, remote: 'gdrive', about: { at: fresh ? 'now' : 'before', total_bytes: 2000 * GB, used_bytes: 1500 * GB, free_bytes: 500 * GB }, cap: { state: 'capped', since: '2026-12-22T05:00:00.000Z', how: 'an upload was refused' } },
    accounts: [
      { place: 'pi@student', cluster: 'pi', title: 'π 2.0', label: 'student', used_gb: 800, limit_gb: 3072, kept: { count: 2, bytes: 40 * GB }, waiting: { count: 1, bytes: 5 * GB }, relay_mb_per_sec: 61.5 },
      { place: 'siyuan@student', cluster: 'siyuan', title: 'Siyuan-1', label: 'student', used_gb: null, limit_gb: null, kept: { count: 0, bytes: 0 }, waiting: { count: 0, bytes: 0 }, relay_mb_per_sec: null },
    ],
    relay: { enabled: true, mode: 'always', state: 'ok', transfers: 4, chunk_mb: 64 },
    login_cpu: { budget: 60, used: 12 },
    held: { open: 3, kept: { count: 2, bytes: 40 * GB }, waiting: { count: 1, bytes: 5 * GB }, items: [{ id: 'run_a', state: 'kept', at: 'pi@student:/home/x/results' }] },
    copies: { running: 1, waiting: 2, resend_minutes: 30, items: [] },
  }),
});

test('the page gets every place in one answer, with what each allows', async () => {
  const storage = startStorage({ b2: bucket(), hpc: layer });
  const view = await storage.view({ fresh: true });
  assert.deepEqual(view.b2, { state: 'ok', bucket: 'labdata', counted_at: '2026-12-22T07:00:00.000Z', bytes: 520 * GB, files: 64000, storage_usd_month: 3.61, lent_keys: 1 });
  assert.deepEqual([view.drive.set_up, view.drive.cap.state, view.drive.about.at, view.hpc.on, view.hpc.accounts.length], [true, 'capped', 'now', true, 2]);
  assert.deepEqual([view.held.kept.count, view.copies.waiting, view.copies.resend_minutes], [2, 2, 30]);
  // The limits are the providers' own figures: no daily limit on B2, 750 GB a day on Drive.
  assert.deepEqual([view.limits.b2.upload_per_day_gb, view.limits.drive.upload_per_day_gb, view.limits.drive.max_file_tb, view.limits.b2.max_file_tb], [null, 750, 5, 10]);
  assert.equal(view.limits, LIMITS);
  assert.ok(!JSON.stringify(view).includes('never shown'), 'no key leaves the bucket layer');
  // Without a fresh look the layer is asked for what it has.
  assert.equal((await storage.view()).drive.about.at, 'before');
});

test('a session gets the same in a few lines: where to put what, what is full, what waits', async () => {
  const storage = startStorage({ b2: bucket(), hpc: layer });
  const brief = await storage.brief();
  assert.deepEqual(brief.b2, { state: 'ok', stored_gb: 520, files: 64000, upload_limit: 'none', usd_per_tb_month: LIMITS.b2.storage_usd_tb_month });
  assert.deepEqual(brief.drive, { set_up: true, uploads: 'capped', refused_since: '2026-12-22T05:00:00.000Z', free_gb: 500, used_gb: 1500, upload_limit_gb_per_day: 750, max_file_tb: 5 });
  assert.deepEqual(brief.hpc, [{ at: 'pi@student', used_gb: 800, limit_gb: 3072, kept_here_only: 2 }, { at: 'siyuan@student', used_gb: null, limit_gb: null, kept_here_only: 0 }]);
  assert.deepEqual([brief.waiting_for_drive, brief.kept_on_hpc_only], [{ items: 1, gb: 5, copies: 2 }, { items: 2, gb: 40 }]);
  assert.equal(brief.rule, 'uploads go to B2 first');
  // Small: it is read by every session that asks.
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) < 900, `${Buffer.byteLength(JSON.stringify(brief))} bytes`);
  assert.ok(!JSON.stringify(brief).includes('/home/x'), 'no path of another session');
});

test('with the supercomputer off or the bucket not set up, the page still answers', async () => {
  const storage = startStorage({ b2: bucket({ state: 'not_set_up', bucket: undefined, usage: undefined, costs: undefined, lent_keys: undefined }), hpc: () => undefined, driveSetUp: async () => true });
  const view = await storage.view();
  assert.deepEqual(view.b2, { state: 'not_set_up', bucket: null, counted_at: null, bytes: null, files: null, storage_usd_month: null, lent_keys: 0 });
  assert.deepEqual(view.drive, { set_up: true, about: null, cap: { state: 'unknown' } });
  assert.deepEqual([view.hpc, view.held.open, view.copies.items], [{ on: false, accounts: [], relay: null, login_cpu: null }, 0, []]);
  const brief = await storage.brief();
  assert.deepEqual([brief.b2.stored_gb, brief.drive.uploads, brief.hpc, brief.waiting_for_drive.items], [null, 'unknown', [], 0]);
  // Drive's own layer failing is not the page failing.
  const broken = startStorage({ b2: bucket(), hpc: () => undefined, driveSetUp: async () => { throw new Error('no'); } });
  assert.equal((await broken.view()).drive.set_up, false);
});
