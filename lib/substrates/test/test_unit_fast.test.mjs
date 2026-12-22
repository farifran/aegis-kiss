import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest, compareCodeUnits, escapeRegex, isPlainObject } from '../../lib/canonical_json.mjs';
import { parseBriefArgs, parseCheckArgs, parseRecordReviewArgs, parseVerifyContractArgs } from '../../lib/cli_args.mjs';
import { hasPackageJsonDependencyChange, isDependencyManifestPath } from '../../lib/dependency_guard.mjs';

// Fast unit layer: pure functions, table-driven finite domains, no subprocess/git/eslint.
// Boundary behaviour (exit codes, TTY, hooks) stays in the full suite.

test('unit: cli parsers aceitam domínios finitos válidos (tabela)', () => {
  const cases = [
    [() => parseBriefArgs(['demanda']), { useIssue: false, emitJson: false, explicitFiles: [], positional: ['demanda'] }],
    [() => parseBriefArgs(['--issue', '--json', '--files', 'a.ts,b.ts']), { useIssue: true, emitJson: true, explicitFiles: ['a.ts', 'b.ts'], positional: [] }],
    [() => parseVerifyContractArgs([]), { dryRun: false, emitJson: false, rawPath: null }],
    [() => parseVerifyContractArgs(['--dry-run', '--json', 'c.md']), { dryRun: true, emitJson: true, rawPath: 'c.md' }],
    [() => parseRecordReviewArgs(['PASS']).verdict, 'PASS'],
    [() => parseRecordReviewArgs(['SKIP', '--stage', 'S4.2', '--json']).stage, 'S4.2'],
    [() => parseCheckArgs(['--skip-diff', '--json']).skipDiff, true],
    [() => parseCheckArgs(['--allow', 'a.ts,b.ts', 'c.ts']).allowPaths, ['a.ts', 'b.ts', 'c.ts']],
    [() => parseCheckArgs(['--ci', '--base', 'main', '--warn-only']).ci, true],
  ];
  for (const [run, expected] of cases) assert.deepEqual(run(), expected);
});

test('unit: cli parsers rejeitam flags inválidas (tabela)', () => {
  const cases = [
    [() => parseBriefArgs(['--nope']), /unknown_flag:--nope/],
    [() => parseBriefArgs(['--files']), /missing_files_argument/],
    [() => parseVerifyContractArgs(['a.md', 'b.md']), /invalid_verify_contract_arity/],
    [() => parseRecordReviewArgs(['MAYBE']), /invalid_review_verdict/],
    [() => parseRecordReviewArgs(['PASS', '--stage', 'S9']), /invalid_review_stage:S9/],
    [() => parseCheckArgs(['--bad']), /unknown_argument:--bad/],
    [() => parseCheckArgs(['--ci']), /missing_required_flag:--base/],
    [() => parseCheckArgs(['--base', 'main']), /flag_requires_ci:--base/],
    [() => parseCheckArgs(['--allow']), /missing_argument_for:--allow/],
  ];
  for (const [run, pattern] of cases) assert.throws(run, pattern);
});

test('unit: canonical digest é estável a ordem de chaves (tabela)', () => {
  const equal = [
    [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    [{ x: [{ p: 1, q: 2 }] }, { x: [{ q: 2, p: 1 }] }],
    ['texto', 'texto'],
    [null, null],
  ];
  for (const [a, b] of equal) assert.equal(canonicalDigest(a), canonicalDigest(b));
  assert.notEqual(canonicalDigest({ a: 1 }), canonicalDigest({ a: 2 }));
  assert.deepEqual([compareCodeUnits('a', 'b'), compareCodeUnits('b', 'a'), compareCodeUnits('a', 'a')], [-1, 1, 0]);
  assert.deepEqual([isPlainObject({}), isPlainObject([]), isPlainObject(null)], [true, false, false]);
  assert.equal(escapeRegex('a.b*c'), 'a\\.b\\*c');
});

test('unit: dependency manifest paths (tabela)', () => {
  const cases = [
    ['package.json', true], ['./package-lock.json', true], ['requirements-dev.txt', true],
    ['pyproject.toml', true], ['src/package.json', true],
    ['src/index.ts', false], ['test/package.json', false], ['fixtures/requirements.txt', false],
    ['', false], ['README.md', false],
  ];
  for (const [path, expected] of cases) assert.equal(isDependencyManifestPath(path), expected, path);
});

test('unit: package.json dependency change é semântico (tabela)', () => {
  const base = JSON.stringify({ scripts: { test: 'a' }, dependencies: { x: '1' } });
  const cases = [
    [JSON.stringify({ scripts: { test: 'b' }, dependencies: { x: '1' } }), false],
    [JSON.stringify({ dependencies: { x: '2' } }), true],
    [JSON.stringify({ dependencies: { x: '1', y: '1' } }), true],
    ['{invalid', true],
  ];
  for (const [currentText, changed] of cases) {
    assert.equal(hasPackageJsonDependencyChange({ baseText: base, currentText }).changed, changed);
  }
});
