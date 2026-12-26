import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

test('holdout: applies multi-hunk patch tracking cumulative line offset', () => {
  const original = [
    'line1',
    'line2',
    'line3',
    'line4',
    'line5',
    'line6',
    'line7',
    'line8',
  ].join('\n') + '\n';

  const patch = [
    '@@ -1,3 +1,5 @@',
    ' line1',
    '+insertedA',
    '+insertedB',
    ' line2',
    ' line3',
    '@@ -6,3 +8,2 @@',
    ' line6',
    '-line7',
    ' line8',
  ].join('\n') + '\n';

  const res = mod.applyUnifiedPatch(original, patch);
  assert.equal(res.ok, true);
  assert.equal(res.hunksApplied, 2);
  assert.equal(
    res.content,
    ['line1', 'insertedA', 'insertedB', 'line2', 'line3', 'line4', 'line5', 'line6', 'line8'].join('\n') + '\n',
  );
});

test('holdout: supports abbreviated hunk header without count (count = 1)', () => {
  const original = 'a\nb\nc\n';
  const patch = '@@ -2 +2 @@\n-b\n+B\n';
  const res = mod.applyUnifiedPatch(original, patch);
  assert.equal(res.ok, true);
  assert.equal(res.hunksApplied, 1);
  assert.equal(res.content, 'a\nB\nc\n');
});

test('holdout: rolls back atomically when second hunk context mismatches', () => {
  const original = 'a\nb\nc\nd\ne\nf\n';
  const patch = [
    '@@ -1,2 +1,2 @@',
    '-a',
    '+A',
    ' b',
    '@@ -5,2 +5,2 @@',
    ' WRONG_CONTEXT',
    '-f',
    '+F',
  ].join('\n') + '\n';

  const res = mod.applyUnifiedPatch(original, patch);
  assert.equal(res.ok, false);
  assert.equal(res.hunksApplied, 0);
  assert.equal(res.content, original);
  assert.ok(res.error && typeof res.error.code === 'string');
  assert.equal(res.error.hunkIndex, 1);
});

test('holdout: rejects empty or malformed patch with structured error', () => {
  const original = 'hello\n';
  for (const bad of ['', 'not a unified diff\n', '@@ -bad +bad @@\n-hello\n']) {
    const res = mod.applyUnifiedPatch(original, bad);
    assert.equal(res.ok, false);
    assert.equal(res.hunksApplied, 0);
    assert.equal(res.content, original);
    assert.ok(res.error && typeof res.error.code === 'string');
  }
});

test('holdout: preserves CRLF line endings and absence of trailing newline', () => {
  const original = 'one\r\ntwo\r\nthree';
  const patch = '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
  const res = mod.applyUnifiedPatch(original, patch);
  assert.equal(res.ok, true);
  assert.equal(res.content, 'one\r\nTWO\r\nthree');
});
