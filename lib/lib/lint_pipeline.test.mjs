import assert from 'node:assert/strict';
import {
  ensureTypeImport,
  estimateRobotMs,
  findAnyOnLine,
  isDiscardedTypeText,
  matchDeclaredTypeByName,
  matchDeclaredTypeByProperties,
} from './lint_pipeline.mjs';
import { createRequire } from 'node:module';


assert.equal(isDiscardedTypeText('any'), true);
assert.equal(isDiscardedTypeText('unknown'), true);
assert.equal(isDiscardedTypeText('Habit'), false);
assert.equal(isDiscardedTypeText(''), true);
assert.equal(isDiscardedTypeText(null), true);
assert.equal(isDiscardedTypeText('import("./state").Habit'), true);

const index = {
  byName: new Map([
    ['Habit', { name: 'Habit', properties: ['id', 'createdOn', 'scheduleHistory'] }],
    ['AppState', { name: 'AppState', properties: ['version', 'habits', 'dailyData', 'monthlyLogs'] }],
    ['HabitSchedule', { name: 'HabitSchedule', properties: ['startDate', 'icon', 'color', 'goal', 'times'] }],
    ['Event', { name: 'Event', properties: ['type', 'target'] }],
  ]),
};

assert.equal(matchDeclaredTypeByName('habit', index), 'Habit');
assert.equal(matchDeclaredTypeByName('winnerHabit', index), 'Habit');
assert.equal(matchDeclaredTypeByName('appState', index), 'AppState');
assert.equal(matchDeclaredTypeByName('localState', index), 'AppState');
assert.equal(matchDeclaredTypeByName('', index), null);
assert.equal(matchDeclaredTypeByName(null, index), null);
assert.equal(matchDeclaredTypeByName('xyz', index), null);

assert.equal(matchDeclaredTypeByProperties(['id', 'scheduleHistory'], index), 'Habit');
assert.equal(matchDeclaredTypeByProperties(['habits', 'monthlyLogs'], index), 'AppState');
assert.equal(matchDeclaredTypeByProperties(['id'], index), null);
assert.equal(matchDeclaredTypeByProperties([], index), null);
assert.equal(matchDeclaredTypeByProperties(null, index), null);

const imported = ensureTypeImport('const x = 1;\n', 'Habit', 'services/cloud.ts', 'state.ts');
assert.equal(imported.changed, true);
assert.ok(imported.text.includes("import type { Habit } from '../state'"));

const already = ensureTypeImport("import type { Habit } from '../state';\n", 'Habit', 'services/cloud.ts', 'state.ts');
assert.equal(already.changed, false);

const merged = ensureTypeImport("import type { AppState } from '../state';\n", 'Habit', 'services/cloud.ts', 'state.ts');
assert.equal(merged.changed, true);
assert.ok(merged.text.includes('AppState') && merged.text.includes('Habit'));

assert.equal(estimateRobotMs(0, 0), 0);
assert.equal(isDiscardedTypeText('HTMLScriptElement'), false);

const ts = createRequire(import.meta.url)('typescript');
const shifted = "import type { AppState } from '../state';\n(local as any).habits.push(1);\n";
const hits = findAnyOnLine(ts, 'sample.ts', shifted, 2, 'cast');
assert.equal(hits.length, 1);
assert.equal(shifted.slice(hits[0].start, hits[0].end), 'any');
assert.equal(shifted.slice(hits[0].end, hits[0].end + 8), ').habits');
assert.equal(findAnyOnLine(ts, 'sample.ts', shifted, 1, 'cast').length, 0);
assert.equal(findAnyOnLine(ts, 'sample.ts', '', 1, 'cast').length, 0);
assert.ok(estimateRobotMs(10, 2) > 0);
assert.equal(estimateRobotMs(NaN, 2), 0);

console.log('lint_pipeline: ok');
