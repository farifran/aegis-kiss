import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace);
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
test('scheduled occurrences, pending today, pauses and ignored completions', () => {
  // Mon/Wed/Fri. 2026-12-21 Mon, 23 Wed, 25 Fri, 28 Mon.
  assert.equal(mod.currentStreak({ weekdays:[1,3,5], completedDates:['2026-12-21','2026-12-23','2026-12-23','2026-12-24','2026-12-29'], pausedDates:['2026-12-25'], today:'2026-12-28' }), 2);
  assert.equal(mod.currentStreak({ weekdays:[1,3,5], completedDates:['2026-12-21','2026-12-23','2026-12-25'], pausedDates:[], today:'2026-12-28' }), 3);
  assert.equal(mod.currentStreak({ weekdays:[1,3,5], completedDates:['2026-12-21','2026-12-25'], pausedDates:[], today:'2026-12-26' }), 0);
  assert.equal(mod.currentStreak({ weekdays:[2,4], completedDates:['2026-12-22','2026-12-24'], pausedDates:['2026-12-24'], today:'2026-12-25' }), 1);
});
