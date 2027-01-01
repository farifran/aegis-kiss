import assert from 'node:assert/strict';
import process from 'node:process';
import { checkSyntax, delimiterBalance, evaluateClose, runProbe } from './syntax_probe_gate.mjs';

const good = 'export function add(a, b) { return a + b; }';
const cases = [
  { name: 'add-pos', call: 'add', args: [2, 3], expect: 5 },
  { name: 'add-zero', call: 'add', args: [0, 0], expect: 0 },
  { name: 'add-neg', call: 'add', args: [-1, 1], expect: 0 },
];

// Forensic case 1: truncated mid-function (hard-04 restored stamped this).
const truncated = 'export function purge(records, cutoff) {\n  return records.filter(r => r.ts >= cutoff';
let r = await evaluateClose({ code: truncated, finishReason: 'length', probeCases: cases });
assert.equal(r.ok, false); assert.equal(r.code, 'CODE_TRUNCATED');
assert.equal(r.ledger.finishReason, 'length'); assert.equal(r.ledger.truncated, true);
assert.equal(r.repair.action, 'resend-complete-code');

// Truncation detected even without finish_reason (unbalanced delimiters).
r = await evaluateClose({ code: truncated, probeCases: cases });
assert.equal(r.code, 'CODE_TRUNCATED'); assert.ok(r.ledger.unclosedDelimiters > 0);

// Forensic case 2: balanced but SyntaxError -> concrete line repair.
const broken = 'export function add(a, b) {\n  return a + ;\n}';
r = await evaluateClose({ code: broken, probeCases: cases });
assert.equal(r.ok, false); assert.equal(r.code, 'SYNTAX_ERROR');
assert.equal(r.repair.line, 2); assert.match(r.repair.reason, /SyntaxError/);

// Probe failure: syntactically fine, wrong result -> named failure, no close.
r = await evaluateClose({ code: 'export function add(a, b) { return a - b; }', probeCases: cases });
assert.equal(r.code, 'PROBE_FAILED'); assert.equal(r.ledger.probe.passed, 1);
assert.equal(r.repair.failures[0].name, 'add-pos');

// Empty and good paths.
assert.equal((await evaluateClose({ code: '  ' })).code, 'EMPTY_CODE');
r = await evaluateClose({ code: good, finishReason: 'stop', probeCases: cases });
assert.equal(r.ok, true); assert.equal(r.code, 'CLOSE_OK');
assert.equal(r.ledger.probe.passed, 3); assert.equal(r.ledger.modelTurns, 0);

assert.equal(checkSyntax(good).ok, true);
const previousNodeOptions = process.env['NODE_OPTIONS'];
process.env['NODE_OPTIONS'] = '--require ./aegis-syntax-probe-missing-preload.cjs';
try {
  assert.equal(checkSyntax(good).ok, true, 'syntax check usa env sanitizado e ignora NODE_OPTIONS herdado');
} finally {
  if (previousNodeOptions === undefined) delete process.env['NODE_OPTIONS'];
  else process.env['NODE_OPTIONS'] = previousNodeOptions;
}
assert.equal(delimiterBalance('const s = "}"; // }').balanced, true);

const missingNamed = await runProbe(
  'export default function add(a, b) { return a + b; }\nexport function other() { return 0; }',
  [{ name: 'add-pos', call: 'add', args: [2, 3], expect: 5 }],
);
assert.equal(missingNamed.passed, 0);
assert.match(String(missingNamed.failures[0]?.error), /export add is not a function/);
const defaultCall = await runProbe(
  'export default function add(a, b) { return a + b; }',
  [{ name: 'add-pos', call: 'default', args: [2, 3], expect: 5 }],
);
assert.equal(defaultCall.passed, 1);
const absentCall = await runProbe(
  'export default function add(a, b) { return a + b; }',
  [{ name: 'add-pos', args: [2, 3], expect: 5 }],
);
assert.equal(absentCall.passed, 1);
// Compact driver wiring: summary + parse-validated event + concrete repair.
r = await evaluateClose({ code: broken, probeCases: cases });
assert.match(r.ledger.summary, /gate=syntax-probe/);
assert.match(r.event, /AEGIS..EVENT/);
assert.equal(r.repair.summary, r.ledger.summary);
r = await evaluateClose({ code: good, finishReason: 'stop', probeCases: cases });
assert.equal(r.ok, true); assert.equal(r.event, undefined);
assert.match(r.ledger.summary, /probe=3\/3/);
console.log('syntax_probe_gate: 12/12 + compact wiring ok');
