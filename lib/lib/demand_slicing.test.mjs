import assert from 'node:assert/strict';
import { planSlices, renderSlicePlan } from './demand_slicing.mjs';
import { acceptField, buildSystemDraft, sealDraft } from './restored_draft.mjs';

// Small demand: untouched, one slice, no ceremony.
const small = planSlices([{ path: 'a.ts', points: 3 }, { path: 'b.ts', points: 2 }]);
assert.equal(small.automatic, false);
assert.equal(small.slices.length, 1);
assert.equal(small.slices[0].oversized, false); // whole by design, no false alarm
assert.ok(!renderSlicePlan(small).includes('dependências amarradas'));

// City demand (lint-like): 43 files, 329 points -> automatic slices,
// every file exactly once, caps respected for independent files.
const city = Array.from({ length: 43 }, (_, i) => ({ path: `f${String(i).padStart(2, '0')}.ts`, points: i === 0 ? 112 : 5 }));
const plan = planSlices(city);
assert.equal(plan.automatic, true);
assert.equal(plan.totalFiles, 43);
assert.equal(plan.totalPoints, 112 + 42 * 5);
const all = plan.slices.flatMap((s) => s.files);
assert.equal(new Set(all).size, 43);
// One file per slice (measured: multi-file slices stall in exploration).
assert.equal(plan.slices.length, 43);
for (const s of plan.slices) assert.equal(s.files.length, 1);
// The 112-point file alone exceeds the points cap: flagged, not split,
// and the sealed reason says points, not tied dependencies.
const big = plan.slices.find((s) => s.files.includes('f00.ts'));
assert.equal(big.oversized, true);
assert.equal(big.oversizedReason, 'pontos');
assert.ok(renderSlicePlan(plan).includes('acima do teto de pontos'));
assert.ok(renderSlicePlan(plan).includes('automático'));

// Dependencies stay together even across the cap.
const dep = planSlices([
  ...Array.from({ length: 10 }, (_, i) => ({ path: `d${i}.ts`, points: 20, deps: i ? [`d${i - 1}.ts`] : [] })),
  { path: 'solo.ts', points: 5 },
]);
const chain = dep.slices.find((s) => s.files.includes('d0.ts'));
assert.equal(chain.files.length, 10);
assert.equal(chain.oversized, true);
assert.ok(!chain.files.includes('solo.ts'));

// Empty / junk input: no slices, no crash.
assert.equal(planSlices([]).slices.length, 0);
assert.equal(planSlices([null, '', { points: 9 }]).slices.length, 0);

// Draft integration: slice plan is a draft field the human seals; model
// still cannot seal, and pending field blocks the human seal.
const d = buildSystemDraft('corrigir avisos', city.map((f) => f.path), city);
assert.equal(d.slicePlan.automatic, true);
assert.ok(!('slicePlan' in d.fields)); // contract schema rejects unknown keys
assert.equal(sealDraft(d, 'human').code, 'DRAFT_FIELDS_NOT_EXPLICIT');
for (const f of Object.keys(d.fields)) acceptField(d, f);
assert.equal(sealDraft(d, 'model').code, 'SEAL_REQUIRES_HUMAN');
assert.equal(sealDraft(d, 'human').ok, true);
console.log('demand_slicing: ok');
