import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

test('holdout: accumulates fractional refill across sub-second ticks without starvation', () => {
  const clock = mod.createMonotonicClock(1000);
  const limiter = mod.createRateLimiter({ capacity: 2, refillPerSecond: 1, clock });
  assert.equal(limiter.consume('t1', 2).allowed, true);
  assert.equal(limiter.consume('t1', 1).allowed, false);

  // 10 ticks of 100ms = 1000ms => 1.0 token total
  for (let i = 0; i < 9; i += 1) {
    clock.advance(100);
    assert.equal(limiter.consume('t1', 1).allowed, false);
  }
  clock.advance(100);
  const res = limiter.consume('t1', 1);
  assert.equal(res.allowed, true);
  assert.equal(res.retryAfterMs, 0);
});

test('holdout: computes exact ceil retryAfterMs and handles cost > capacity without mutating state', () => {
  const clock = mod.createMonotonicClock(0);
  const limiter = mod.createRateLimiter({ capacity: 3, refillPerSecond: 2, clock });
  // Drain to 0
  assert.equal(limiter.consume('acme', 3).allowed, true);
  // Need 1 token at 2 tokens/sec => 500ms; advance 150ms => 0.3 tokens, need 0.7 => 350ms
  clock.advance(150);
  const denied = limiter.consume('acme', 1);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 350);

  // Advancing by retryAfterMs must succeed
  clock.advance(denied.retryAfterMs);
  const ok = limiter.consume('acme', 1);
  assert.equal(ok.allowed, true);
  assert.equal(ok.retryAfterMs, 0);

  // cost > capacity is permanently unsatisfiable: retryAfterMs === null, state untouched
  clock.advance(10_000); // refills to cap 3
  const before = limiter.inspect('acme').tokens;
  assert.equal(before, 3);
  const impossible = limiter.consume('acme', 4);
  assert.equal(impossible.allowed, false);
  assert.equal(impossible.retryAfterMs, null);
  assert.equal(limiter.inspect('acme').tokens, 3);
});

test('holdout: rejects invalid costs and empty tenantId with RangeError without mutating bucket', () => {
  const clock = mod.createMonotonicClock(500);
  const limiter = mod.createRateLimiter({ capacity: 5, refillPerSecond: 1, clock });
  limiter.consume('u1', 2);
  const snap = limiter.inspect('u1').tokens;
  for (const badCost of [0, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1']) {
    assert.throws(() => limiter.consume('u1', badCost), RangeError);
  }
  assert.throws(() => limiter.consume('', 1), RangeError);
  assert.throws(() => limiter.consume('   ', 1), RangeError);
  assert.equal(limiter.inspect('u1').tokens, snap);
});

test('holdout: backward clock jump does not deduct tokens and tenants remain isolated', () => {
  let now = 5000;
  const clock = { now: () => now };
  const limiter = mod.createRateLimiter({ capacity: 4, refillPerSecond: 2, clock });
  assert.equal(limiter.consume('a', 1).allowed, true); // 3 left
  now = 2000; // clock jumps backward!
  assert.equal(limiter.inspect('a').tokens, 3);
  assert.equal(limiter.consume('a', 1).allowed, true); // 2 left
  now = 5500; // 500ms past original 5000 => +1 token -> 3 left
  assert.equal(limiter.inspect('a').tokens, 3);
  assert.equal(limiter.inspect('b').tokens, 4);
});
