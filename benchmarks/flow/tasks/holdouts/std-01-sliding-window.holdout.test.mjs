import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const { createLimiter } = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
test('expiry exactly at windowMs and retryAfter', () => {
  let t = 0; const l = createLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.equal(l.tryAcquire('a'), true); t = 400; assert.equal(l.tryAcquire('a'), true);
  assert.equal(l.remaining('a'), 0); assert.equal(l.retryAfterMs('a'), 600);
  t = 999; assert.equal(l.tryAcquire('a'), false); assert.equal(l.retryAfterMs('a'), 1);
  t = 1000; assert.equal(l.remaining('a'), 1); assert.equal(l.tryAcquire('a'), true);
  assert.equal(l.retryAfterMs('a'), 400);
});
test('per key isolation and validation', () => {
  let t = 0; const l = createLimiter({ limit: 1, windowMs: 100, now: () => t });
  assert.equal(l.tryAcquire('a'), true); assert.equal(l.tryAcquire('b'), true);
  assert.equal(l.remaining('c'), 1); assert.equal(l.retryAfterMs('c'), 0);
  assert.throws(() => createLimiter({ limit: 0, windowMs: 100 }), RangeError);
  assert.throws(() => createLimiter({ limit: 1.5, windowMs: 100 }), RangeError);
  assert.throws(() => createLimiter({ limit: 1, windowMs: 0 }), RangeError);
  assert.throws(() => createLimiter({ limit: 1, windowMs: Infinity }), RangeError);
  assert.throws(() => l.tryAcquire(''), RangeError);
  assert.throws(() => l.remaining(3), RangeError);
});
