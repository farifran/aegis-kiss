import assert from 'node:assert/strict';import test from 'node:test';import {addBusinessDays} from '../src/index.mjs';
test('holdout',()=>{
 assert.equal(addBusinessDays('2026-12-25',1),'2026-12-28'); // sex->seg
 assert.equal(addBusinessDays('2026-12-28',-1),'2026-12-25');
 assert.equal(addBusinessDays('2026-12-26',0),'2026-12-26'); // sab zero
 assert.equal(addBusinessDays('2026-12-24',1,['2026-12-25']),'2026-12-28');
 assert.equal(addBusinessDays('2026-12-24',1,['2026-12-26','2026-12-26']),'2026-12-25');
 assert.equal(addBusinessDays('2024-02-28',1),'2024-02-29');
 assert.equal(addBusinessDays('2026-12-31',1),'2027-01-01');
 assert.equal(addBusinessDays('2027-01-01',-1),'2026-12-31');
 assert.throws(()=>addBusinessDays('2026-02-30',1),RangeError);
 assert.throws(()=>addBusinessDays('25/12/2026',1),TypeError);
 assert.throws(()=>addBusinessDays('2026-12-25',1.5),RangeError);
 assert.throws(()=>addBusinessDays('2026-12-25',1,'x'),TypeError);
});
