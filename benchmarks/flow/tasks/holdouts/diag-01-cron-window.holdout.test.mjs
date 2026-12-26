import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

test('holdout: half-open window [fromMs, toMs) includes fromMs and excludes toMs', () => {
  const from = Date.UTC(2025, 0, 10, 8, 0, 0);
  const to = Date.UTC(2025, 0, 10, 9, 0, 0);
  assert.equal(mod.nextRunInWindow('0 * * * *', from, to), from);
  assert.deepEqual(mod.listRunsInWindow('0 * * * *', from, to), [from]);
  assert.equal(mod.nextRunInWindow('0 9 * * *', from, to), null);
});

test('holdout: crosses non-leap Feb->Mar, leap Feb 29, and Dec 31->Jan 1 boundaries', () => {
  // Non-leap 2025: Feb 28 23:30 -> Mar 2 00:00, daily 00:15
  const nonLeapFrom = Date.UTC(2025, 1, 28, 23, 30, 0);
  const nonLeapTo = Date.UTC(2025, 2, 2, 0, 0, 0);
  assert.equal(mod.nextRunInWindow('15 0 * * *', nonLeapFrom, nonLeapTo), Date.UTC(2025, 2, 1, 0, 15, 0));

  // Leap 2024: Feb 28 23:30 -> Mar 2 00:00, daily 00:15 hits Feb 29 and Mar 1
  const leapFrom = Date.UTC(2024, 1, 28, 23, 30, 0);
  const leapTo = Date.UTC(2024, 2, 2, 0, 0, 0);
  assert.deepEqual(mod.listRunsInWindow('15 0 * * *', leapFrom, leapTo), [
    Date.UTC(2024, 1, 29, 0, 15, 0),
    Date.UTC(2024, 2, 1, 0, 15, 0),
  ]);

  // Year boundary: Dec 31 23:45 -> Jan 1 01:00
  const yearFrom = Date.UTC(2025, 11, 31, 23, 45, 0);
  const yearTo = Date.UTC(2026, 0, 1, 1, 0, 0);
  assert.equal(mod.nextRunInWindow('0 0 1 1 *', yearFrom, yearTo), Date.UTC(2026, 0, 1, 0, 0, 0));
});

test('holdout: evaluates cron fields in offsetMinutes local wall time and returns UTC ms', () => {
  // 09:00 UTC-3 (-180) === 12:00 UTC
  const from = Date.UTC(2025, 4, 15, 10, 0, 0);
  const to = Date.UTC(2025, 4, 15, 14, 0, 0);
  assert.equal(
    mod.nextRunInWindow('0 9 * * *', from, to, { offsetMinutes: -180 }),
    Date.UTC(2025, 4, 15, 12, 0, 0),
  );

  // UTC+5:30 (+330): 2025-05-01 20:00 UTC is 2025-05-02 01:30 local (dayOfMonth = 2)
  const fromPlus = Date.UTC(2025, 4, 1, 18, 0, 0);
  const toPlus = Date.UTC(2025, 4, 1, 22, 0, 0);
  assert.equal(
    mod.nextRunInWindow('30 1 2 5 *', fromPlus, toPlus, { offsetMinutes: 330 }),
    Date.UTC(2025, 4, 1, 20, 0, 0),
  );
});

test('holdout: listRunsInWindow respects limit and ascending order', () => {
  const from = Date.UTC(2025, 3, 1, 0, 0, 0);
  const to = Date.UTC(2025, 3, 1, 2, 0, 0);
  const runs = mod.listRunsInWindow('*/15 * * * *', from, to, { limit: 3 });
  assert.deepEqual(runs, [
    Date.UTC(2025, 3, 1, 0, 0, 0),
    Date.UTC(2025, 3, 1, 0, 15, 0),
    Date.UTC(2025, 3, 1, 0, 30, 0),
  ]);
});

test('holdout: rejects invalid boundaries and out-of-range offsetMinutes with RangeError', () => {
  const base = Date.UTC(2025, 0, 1, 0, 0, 0);
  assert.throws(() => mod.nextRunInWindow('* * * * *', Number.NaN, base + 60_000), RangeError);
  assert.throws(() => mod.nextRunInWindow('* * * * *', base, Number.POSITIVE_INFINITY), RangeError);
  assert.throws(() => mod.nextRunInWindow('* * * * *', base, base), RangeError);
  assert.throws(() => mod.nextRunInWindow('* * * * *', base + 1000, base), RangeError);
  assert.throws(() => mod.nextRunInWindow('* * * * *', base, base + 60_000, { offsetMinutes: 900 }), RangeError);
  assert.throws(() => mod.listRunsInWindow('* * * * *', base, base + 60_000, { offsetMinutes: -721 }), RangeError);
  assert.throws(() => mod.listRunsInWindow('* * * * *', base, base + 60_000, { offsetMinutes: Number.NaN }), RangeError);
});
