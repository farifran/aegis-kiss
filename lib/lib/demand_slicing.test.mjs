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
// One file per slice; the 112-point file sub-slices by points (4x28),
// sequential ranges covering every point once, cap proportional.
for (const s of plan.slices) assert.equal(s.files.length, 1);
const big = plan.slices.filter((s) => s.files.includes('f00.ts'));
assert.equal(big.length, 4);
assert.equal(big.reduce((a, s) => a + s.points, 0), 112);
assert.deepEqual(big.map((s) => [s.subSlice.pointStart, s.subSlice.pointEnd]),
  [[1, 28], [29, 56], [57, 84], [85, 112]]);
for (const s of big) { assert.equal(s.oversized, false); assert.ok(s.capCalls >= 30); }
const smallSlice = plan.slices.find((s) => s.files.includes('f01.ts'));
assert.ok(smallSlice.capCalls < big[0].capCalls); // proportional, not flat
assert.ok(plan.slices.every((s) => s.proof.includes('typecheck')));
assert.ok(renderSlicePlan(plan).includes('subfatia 1/4'));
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

// Boundaries: 60 stays one slice, 61 sub-slices; whole demand with one
// 75-point file sub-slices; big file with a dep still sub-slices flagged;
// legacy limits object does not drop components.
const b60 = planSlices([{path:'x.ts',points:60},...Array.from({length:9},(_,i)=>({path:`y${i}.ts`,points:5}))]);
assert.equal(b60.slices.filter(s=>s.files.includes('x.ts')).length,1);
const b61 = planSlices([{path:'x.ts',points:61},...Array.from({length:9},(_,i)=>({path:`y${i}.ts`,points:5}))]);
assert.ok(b61.slices.filter(s=>s.files.includes('x.ts')).length>=2);
const whole75 = planSlices([{path:'big.ts',points:75}]);
assert.ok(whole75.slices.length>=2 && whole75.slices.every(s=>s.subSlice));
const depBig = planSlices([{path:'big.ts',points:200,deps:['a.ts']},{path:'a.ts',points:9},
  ...Array.from({length:8},(_,i)=>({path:`z${i}.ts`,points:5}))]);
assert.ok(depBig.slices.filter(s=>s.files.includes('big.ts')).length>=4);
assert.equal(depBig.slices.reduce((a,s)=>a+s.points,0),depBig.totalPoints);
const legacy = planSlices(city,{maxFilesPerSlice:1,maxPointsPerSlice:60,wholeMaxFiles:8,wholeMaxPoints:80});
assert.equal(legacy.slices.reduce((a,s)=>a+s.points,0),legacy.totalPoints);
assert.equal(plan.version,2);
console.log('demand_slicing: ok');

// Direct-close strategy: repetitive city demand goes deterministic-first
// with cheap proof during and full proof at closing; non-repetitive or
// small demands keep sliced-robot. Budget guard stops early on spend
// without progress or projection over the named parameter.
import { planExecution, budgetGuard, renderExecutionPlan } from './demand_slicing.mjs';
const rep = planExecution(city, { kinds: { 'no-explicit-any': 319, innerHTML: 8 }, budgetTokens: 3012532, mechanicalTransform: true });
assert.equal(rep.strategy, 'deterministic-first');
assert.ok(rep.phases.some(p => p.includes('padrão estrutural') && p.includes('inferir')));
assert.ok(rep.phases.some(p => p.includes('isolar a quebra')));
assert.ok(rep.phases.some(p => p.includes('parar logo')));
assert.ok(rep.phases[0].includes('sem robô'));
assert.ok(rep.phases.at(-1).includes('prova completa'));
assert.ok(renderExecutionPlan(rep).includes('parar logo'));
const mixed = planExecution(city, { kinds: { a: 100, b: 100, c: 100 } });
assert.equal(mixed.strategy, 'sliced-robot');
assert.equal(planExecution([{ path: 'a.ts', points: 5 }], { kinds: { any: 5 } }).strategy, 'sliced-robot');
assert.equal(budgetGuard({ spentTokens: 100, resolvedPoints: 0, totalPoints: 329, budgetTokens: 3012532 }).stop, false); // cold start
assert.equal(budgetGuard({ spentTokens: 100000, resolvedPoints: 0, totalPoints: 329, budgetTokens: 3012532 }).stop, true);
assert.equal(budgetGuard({ spentTokens: 4000000, resolvedPoints: 100, totalPoints: 329, budgetTokens: 3012532 }).stop, true);
assert.equal(budgetGuard({ spentTokens: 500000, resolvedPoints: 30, totalPoints: 329, budgetTokens: 3012532 }).stop, true); // proj ~5.5M
assert.equal(budgetGuard({ spentTokens: 100000, resolvedPoints: 100, totalPoints: 329, budgetTokens: 3012532 }).stop, false);
assert.equal(budgetGuard({ spentTokens: 500000, resolvedPoints: 5, totalPoints: 329, budgetTokens: 3012532 }).stop, false); // sample too small
assert.equal(budgetGuard({ spentTokens: 9999999, resolvedPoints: 1, totalPoints: 329 }).stop, false); // no parameter
assert.equal(planExecution(city, { kinds: { any: 319 } }).strategy, 'sliced-robot'); // no transform declared
assert.equal(planExecution([], {}).strategy, 'noop');
assert.ok(planExecution(city, { kinds: { x: 100000 }, mechanicalTransform: true }).dominantShare <= 1);
assert.equal(budgetGuard({ spentTokens: 3012532, resolvedPoints: 10, totalPoints: 329, budgetTokens: 3012532 }).stop, true);
assert.equal(budgetGuard({ spentTokens: Infinity, resolvedPoints: 1, totalPoints: 329, budgetTokens: 3012532 }).stop, true);
assert.equal(budgetGuard({ spentTokens: 99000, resolvedPoints: 19, totalPoints: 10000, budgetTokens: 100000 }).stop, true);
import { expectedTypeFromDiagnostic, codemodGuard } from './demand_slicing.mjs';
assert.ok(rep.phases.some(p => p.includes('passe determinístico do checker')));
assert.ok(rep.phases.some(p => p.includes('tsconfig reais')));
assert.ok(rep.phases.some(p => p.includes('as unknown as T')));
assert.ok(!rep.phases.some(p => p.includes('aquecer o robô'))); // briefing removido: não funcionou
assert.ok(!rep.phases.some(p => p.includes('codemod guiado pelo erro'))); // ganho 5/122: substituído pelo checker
assert.equal(expectedTypeFromDiagnostic("Type 'string' is not assignable to type 'Habit | PredefinedHabit'."), 'Habit | PredefinedHabit');
assert.equal(expectedTypeFromDiagnostic("Argument of type 'Record<string, unknown>' is not assignable to parameter of type 'AppState'."), 'AppState');
assert.equal(expectedTypeFromDiagnostic("Property 'push' does not exist on type 'readonly Habit[]'."), 'readonly Habit[]');
assert.equal(expectedTypeFromDiagnostic("Property 'dailySchedule' is missing in type '{ instances: {} }' but required in type 'HabitDailyInfo'."), 'HabitDailyInfo');
assert.equal(expectedTypeFromDiagnostic("Type 'x' is not assignable to type 'any'."), null);
assert.equal(expectedTypeFromDiagnostic("Type 'x' is not assignable to type 'unknown'."), null);
assert.equal(expectedTypeFromDiagnostic("Type 'x' is not assignable to type '{}'."), null);
assert.equal(expectedTypeFromDiagnostic('Cannot find name color.'), null);
assert.equal(expectedTypeFromDiagnostic(''), null);
assert.equal(expectedTypeFromDiagnostic(null), null);
assert.equal(codemodGuard({ keptThisRound: 40, remainingBefore: 122, elapsedMs: 60000, budgetMs: 600000, newExpectedTypes: 12 }).stop, false);
assert.equal(codemodGuard({ keptThisRound: 2, remainingBefore: 122, elapsedMs: 60000, budgetMs: 600000, newExpectedTypes: 3 }).stop, true); // ganho baixo
assert.equal(codemodGuard({ keptThisRound: 0, remainingBefore: 122, elapsedMs: 60000, newExpectedTypes: 0 }).stop, true); // sem tipo novo
assert.equal(codemodGuard({ keptThisRound: 10, remainingBefore: 122, elapsedMs: 700000, budgetMs: 600000, newExpectedTypes: 5 }).stop, true); // tempo
assert.equal(codemodGuard({ keptThisRound: 1, remainingBefore: 10, elapsedMs: 1000, newExpectedTypes: 1 }).stop, false); // resto pequeno
assert.equal(codemodGuard({ keptThisRound: NaN, remainingBefore: 122 }).stop, true); // inválido para alto
console.log('execution_plan: ok');
await import('./checker_pass.test.mjs');
await import('./test_file_pass.test.mjs');
await import('./lint_batch.test.mjs');
