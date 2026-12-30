import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { createReservationStore } = mod;

test('holdout: hold expires exactly at expiresAt, freeing resource and id', () => {
  const store = createReservationStore({ ttlMs: 1000 });
  store.reserve('r1', 'mesa-1', 100);
  assert.equal(store.get('r1', 1099).status, 'held');
  assert.equal(store.reserve('r2', 'mesa-1', 1099).ok, false);
  assert.equal(store.get('r1', 1100).status, 'expired');
  const reused = store.reserve('r1', 'mesa-1', 1100);
  assert.equal(reused.ok, true);
  assert.equal(reused.reservation.createdAt, 1100);
  assert.equal(store.listActive('mesa-1', 1100).length, 1);
});

test('holdout: confirm at or after expiry fails, confirmed never expires and blocks until cancel', () => {
  const store = createReservationStore({ ttlMs: 500 });
  store.reserve('a', 'sala', 0);
  assert.deepEqual(store.confirm('a', 500), { ok: false, reason: 'expired' });
  store.reserve('b', 'sala', 500);
  assert.equal(store.confirm('b', 999).ok, true);
  assert.equal(store.confirm('b', 5000).ok, true);
  assert.equal(store.get('b', 999_999).status, 'confirmed');
  assert.deepEqual(
    store.reserve('c', 'sala', 999_999),
    { ok: false, reason: 'conflict', conflictingId: 'b' },
  );
  assert.equal(store.cancel('b', 999_999).ok, true);
  assert.equal(store.reserve('c', 'sala', 999_999).ok, true);
});

test('holdout: cancel semantics, duplicate id, unknown ids and id reuse after cancel', () => {
  const store = createReservationStore({ ttlMs: 1000 });
  store.reserve('r1', 'mesa', 0);
  assert.deepEqual(store.reserve('r1', 'outra', 10), { ok: false, reason: 'duplicate-id' });
  assert.deepEqual(store.confirm('nope', 10), { ok: false, reason: 'not-found' });
  assert.deepEqual(store.cancel('nope', 10), { ok: false, reason: 'not-found' });
  assert.equal(store.get('nope', 10), null);
  assert.equal(store.cancel('r1', 20).ok, true);
  assert.equal(store.cancel('r1', 30).ok, true);
  assert.deepEqual(store.confirm('r1', 30), { ok: false, reason: 'cancelled' });
  assert.equal(store.reserve('r1', 'mesa', 40).ok, true);
  const exp = createReservationStore({ ttlMs: 100 });
  exp.reserve('x', 'mesa', 0);
  assert.deepEqual(exp.cancel('x', 100), { ok: false, reason: 'expired' });
});

test('holdout: expiry is terminal under a backwards clock and snapshots are copies', () => {
  const store = createReservationStore({ ttlMs: 100 });
  const held = store.reserve('r1', 'mesa', 1000);
  held.reservation.status = 'confirmed';
  assert.equal(store.get('r1', 1000).status, 'held');
  assert.equal(store.get('r1', 1100).status, 'expired');
  assert.equal(store.get('r1', 1000).status, 'expired');
  assert.deepEqual(store.confirm('r1', 1000), { ok: false, reason: 'expired' });
  assert.equal(store.reserve('r2', 'mesa', 1000).ok, true);
});

test('holdout: listActive filters by resource, drops expired and sorts by createdAt then id', () => {
  const store = createReservationStore({ ttlMs: 1000 });
  store.reserve('b', 'mesa', 100);
  store.reserve('a', 'mesa', 100);
  store.reserve('c', 'balcao', 50);
  store.confirm('c', 60);
  assert.deepEqual(store.listActive('mesa', 200).map((r) => r.id), ['b']);
  assert.deepEqual(store.listActive('mesa', 1100).map((r) => r.id), []);
  const store2 = createReservationStore({ ttlMs: 10_000 });
  store2.reserve('b', 'mesa', 100);
  store2.cancel('b', 110);
  store2.reserve('z', 'mesa', 120);
  store2.reserve('y', 'outra', 120);
  assert.deepEqual(store2.listActive('mesa', 200).map((r) => r.id), ['z']);
  assert.deepEqual(store.listActive('balcao', 5000).map((r) => r.id), ['c']);
});

test('holdout: invalid ttl, ids and now throw RangeError', () => {
  for (const badTtl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000']) {
    assert.throws(() => createReservationStore({ ttlMs: badTtl }), RangeError);
  }
  const store = createReservationStore({ ttlMs: 1000 });
  assert.throws(() => store.reserve('', 'mesa', 0), RangeError);
  assert.throws(() => store.reserve('r1', '  ', 0), RangeError);
  assert.throws(() => store.reserve('r1', 'mesa', Number.NaN), RangeError);
  assert.throws(() => store.get('r1', Number.POSITIVE_INFINITY), RangeError);
});
