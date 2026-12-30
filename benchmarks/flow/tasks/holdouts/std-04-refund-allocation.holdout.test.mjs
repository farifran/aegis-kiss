import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const { createRefundLedger } = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
test('cap, idempotent duplicate, key conflict', () => {
  const l = createRefundLedger({ totalCents: 1000 });
  assert.deepEqual(l.refund({ amountCents: 600, idempotencyKey: 'k1' }), { refundedCents: 600, remainingCents: 400, duplicate: false });
  assert.deepEqual(l.refund({ amountCents: 600, idempotencyKey: 'k1' }), { refundedCents: 600, remainingCents: 400, duplicate: true });
  assert.equal(l.refundedCents(), 600);
  assert.throws(() => l.refund({ amountCents: 500, idempotencyKey: 'k1' }), RangeError);
  assert.throws(() => l.refund({ amountCents: 401, idempotencyKey: 'k2' }), RangeError);
  assert.equal(l.remainingCents(), 400);
  assert.deepEqual(l.refund({ amountCents: 400, idempotencyKey: 'k2' }), { refundedCents: 1000, remainingCents: 0, duplicate: false });
  assert.deepEqual(l.refund({ amountCents: 400, idempotencyKey: 'k2' }), { refundedCents: 1000, remainingCents: 0, duplicate: true });
});
test('validation', () => {
  assert.throws(() => createRefundLedger({ totalCents: 0 }), RangeError);
  assert.throws(() => createRefundLedger({ totalCents: 10.5 }), RangeError);
  const l = createRefundLedger({ totalCents: 100 });
  assert.throws(() => l.refund({ amountCents: 0, idempotencyKey: 'k' }), RangeError);
  assert.throws(() => l.refund({ amountCents: 10.5, idempotencyKey: 'k' }), RangeError);
  assert.throws(() => l.refund({ amountCents: 10, idempotencyKey: '' }), RangeError);
  assert.equal(l.refundedCents(), 0);
});
