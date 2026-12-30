import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace);
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
test('business hours across weekend and holiday', () => {
  // Fri 2026-12-25 is holiday here; created Thu 15:00, urgent 4h: Thu 2h + Mon 2h.
  assert.equal(mod.supportDeadline({createdAt:'2026-12-24T15:00:00.000Z',priority:'urgent',holidays:['2026-12-25'],pauses:[]}),'2026-12-28T11:00:00.000Z');
  // Saturday opening starts Monday 09:00; high=8h ends Monday 17:00 exactly.
  assert.equal(mod.supportDeadline({createdAt:'2026-12-26T12:00:00.000Z',priority:'high',holidays:[],pauses:[]}),'2026-12-28T17:00:00.000Z');
});
test('overlapping pauses stop clock once and outside-hours pause is ignored', () => {
  assert.equal(mod.supportDeadline({createdAt:'2026-12-21T09:00:00.000Z',priority:'urgent',holidays:[],pauses:[
    {startsAt:'2026-12-21T10:00:00.000Z',endsAt:'2026-12-21T12:00:00.000Z'},
    {startsAt:'2026-12-21T11:00:00.000Z',endsAt:'2026-12-21T13:00:00.000Z'},
    {startsAt:'2026-12-21T18:00:00.000Z',endsAt:'2026-12-21T20:00:00.000Z'},
  ]}),'2026-12-21T16:00:00.000Z');
  assert.throws(()=>mod.supportDeadline({createdAt:'2026-12-21T09:00:00.000Z',priority:'critical',holidays:[],pauses:[]}),RangeError);
});
