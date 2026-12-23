import assert from 'node:assert/strict';
import { test } from 'node:test';
import { standingRefusal } from '../../src/mcp/hpc-relay.mjs';

const now = Date.parse('2026-01-02T12:00:00Z');
const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
const held = (probes, place, from) => standingRefusal(probes, place, from, now) !== undefined;

test('a key refused at one platform holds back that one alone, for a quarter of an hour', () => {
  const from = { user: 'tester', key: 'KEY', stamp: 'k1' };
  const probes = { 'siyuan@tester': { at: ago(10), ok: false, refused: 'k1' }, 'pi@tester': { at: ago(900), ok: true, accepted: 'k1' } };
  assert.deepEqual([held(probes, 'siyuan@tester', from), held(probes, 'pi@tester', from)], [true, false]);
  probes['siyuan@tester'].at = ago(16);
  assert.equal(held(probes, 'siyuan@tester', from), false);
  // Another key was never refused.
  probes['siyuan@tester'].at = ago(1);
  assert.equal(held(probes, 'siyuan@tester', { ...from, stamp: 'k2' }), false);
});

test('a password turned down is sent nowhere again until a login stood', () => {
  const from = { user: 'tester', stamp: 'p1' };
  const probes = { 'siyuan@tester': { at: ago(900), ok: false, refused: 'p1' }, 'pi@tester': { at: ago(1000), ok: true, accepted: 'p1' } };
  assert.deepEqual([held(probes, 'siyuan@tester', from), held(probes, 'pi@tester', from), held(probes, 'pi@student', { ...from, user: 'student' })], [true, true, false]);
  probes['pi@tester'].at = ago(5);
  assert.equal(held(probes, 'siyuan@tester', from), false);
});
