import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
const { nextRetryDelay, retrySchedule } = mod;

test('holdout: exponential growth saturates at the hard cap, even for huge attempts', () => {
  const opts = { baseMs: 100, maxMs: 1000, factor: 2 };
  assert.deepEqual(retrySchedule(6, opts), [100, 200, 400, 800, 1000, 1000]);
  assert.equal(nextRetryDelay({ ...opts, attempt: 10_000 }), 1000);
  assert.equal(nextRetryDelay({ attempt: 1, baseMs: 500, maxMs: 300 }), 300);
  assert.deepEqual(retrySchedule(0, opts), []);
});

test('holdout: jitter is floored, added before the cap, and never breaks the cap', () => {
  assert.equal(
    nextRetryDelay({ attempt: 1, baseMs: 100, maxMs: 10_000, jitterMs: 50, random: () => 0.999 }),
    149,
  );
  assert.equal(
    nextRetryDelay({ attempt: 1, baseMs: 100, maxMs: 10_000, jitterMs: 50, random: () => 0 }),
    100,
  );
  assert.equal(
    nextRetryDelay({ attempt: 5, baseMs: 100, maxMs: 1000, jitterMs: 500, random: () => 0.999 }),
    1000,
  );
  const draws = [0, 0.5, 0.999];
  assert.deepEqual(
    retrySchedule(3, { baseMs: 100, maxMs: 10_000, factor: 1, jitterMs: 100, random: () => draws.shift() }),
    [100, 150, 199],
  );
});

test('holdout: retryAfterMs is a floor but still capped', () => {
  const opts = { attempt: 1, baseMs: 100, maxMs: 1000 };
  assert.equal(nextRetryDelay({ ...opts, retryAfterMs: 450 }), 450);
  assert.equal(nextRetryDelay({ ...opts, retryAfterMs: 50 }), 100);
  assert.equal(nextRetryDelay({ ...opts, retryAfterMs: 60_000 }), 1000);
});

test('holdout: invalid options throw RangeError', () => {
  const ok = { attempt: 1, baseMs: 100, maxMs: 1000 };
  for (const bad of [
    { ...ok, attempt: 0 }, { ...ok, attempt: 1.5 }, { ...ok, attempt: Number.NaN },
    { ...ok, baseMs: 0 }, { ...ok, baseMs: -5 }, { ...ok, baseMs: Number.POSITIVE_INFINITY },
    { ...ok, maxMs: 0 }, { ...ok, maxMs: Number.NaN },
    { ...ok, factor: 0.5 }, { ...ok, factor: Number.NaN },
    { ...ok, jitterMs: -1 }, { ...ok, retryAfterMs: -1 },
    { ...ok, jitterMs: 10, random: () => 1 },
    { ...ok, jitterMs: 10, random: () => -0.1 },
    { ...ok, jitterMs: 10, random: () => Number.NaN },
  ]) {
    assert.throws(() => nextRetryDelay(bad), RangeError);
  }
  assert.throws(() => retrySchedule(-1, { baseMs: 100, maxMs: 1000 }), RangeError);
  assert.throws(() => retrySchedule(2.5, { baseMs: 100, maxMs: 1000 }), RangeError);
});
