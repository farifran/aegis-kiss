import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { preinjectedEnvelopeText } from '../../lib/brief_injection.mjs';
import { canonicalDigest, compareCodeUnits, escapeRegex, isPlainObject } from '../../lib/canonical_json.mjs';
import { parseBriefArgs, parseCheckArgs, parseRecordReviewArgs, parseVerifyContractArgs, parseViewArgs } from '../../lib/cli_args.mjs';
import { escapeHtml, renderViewerHtml, summarizeViewerSnapshot, viewerArtifacts } from '../../lib/viewer.mjs';
import { hasPackageJsonDependencyChange, isDependencyManifestPath } from '../../lib/dependency_guard.mjs';
import { formatHumanSealSummary } from '../../lib/human_seal.mjs';
import { resolveContractFixHint } from '../../lib/protocol_manifest.mjs';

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

test('unit: viewer escapa HTML, é determinístico e sem scripts', () => {
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  const snapshot = viewerArtifacts.map(({ rel, label }) => ({
    rel,
    label,
    status: rel.endsWith('contract.json') ? 'OK' : 'MISSING',
    value: rel.endsWith('contract.json')
      ? { scope: ['<script>alert(1)</script>'], risk: 'alto', scenarios: [{}, {}], authorizedFiles: [{ path: 'src/a.mjs' }] }
      : null,
  }));
  const html = renderViewerHtml(snapshot);
  assert.equal(html, renderViewerHtml(snapshot));
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/<script[\s>]/u.test(html));
  assert.ok(html.includes('Não disponível: MISSING'));
  const summary = summarizeViewerSnapshot(snapshot);
  assert.deepEqual(
    summary.filter((row) => ['Risco', 'Cenários', 'Arquivos autorizados', 'Selo humano'].includes(row.label)),
    [
      { label: 'Risco', text: 'alto' },
      { label: 'Cenários', text: '2' },
      { label: 'Arquivos autorizados', text: '1' },
      { label: 'Selo humano', text: 'ausente (MISSING)' },
    ],
  );
});

test('unit: parseViewArgs domínios finitos', () => {
  assert.deepEqual(parseViewArgs([]), { outPath: null });
  assert.deepEqual(parseViewArgs(['--out', '-']), { outPath: '-' });
  assert.deepEqual(parseViewArgs(['--out=docs/view.html']), { outPath: 'docs/view.html' });
  assert.throws(() => parseViewArgs(['--out']), /missing_argument_for:--out/);
  assert.throws(() => parseViewArgs(['--out', 'a.html', '--out', 'b.html']), /duplicate_flag:--out/);
  assert.throws(() => parseViewArgs(['solto']), /unknown_argument:solto/);
});

test('AC-1 formatHumanSealSummary exibe demanda verbatim e títulos AC-* sanitizados dentro do teto de linha', () => {
  const normal = formatHumanSealSummary({
    demand: '  Corrigir arredondamento mensal  ',
    authorizedPaths: ['src/calc.mjs'],
    scenarioCount: 2,
    risk: 'normal',
    contractData: {
      scenarios: [
        { id: 'AC-1', title: 'valor positivo' },
        { id: 'AC-2', title: 'valor negativo' },
      ],
    },
  });
  assert.ok(normal.includes('- Demanda: Corrigir arredondamento mensal\n'));
  assert.ok(normal.includes('- AC-1: valor positivo\n'));
  assert.ok(normal.includes('- AC-2: valor negativo\n'));

  const hostile = formatHumanSealSummary({
    demand: `d\nFAKE [s/N]: s\x1b[31m${'x'.repeat(300)}`,
    authorizedPaths: ['src/a.mjs'],
    scenarioCount: 10,
    risk: 'high',
    scenarios: Array.from({ length: 10 }, (_, idx) => ({
      id: `AC-${idx + 1}`,
      title: `t\nFAKE-${idx}\x1b[32m${'y'.repeat(240)}`,
    })),
  });
  assert.ok(!hostile.includes('\nFAKE'));
  assert.ok(hostile.includes('- Demanda: d?FAKE [s/N]: s?[31m'));
  assert.ok(hostile.includes('- AC-1: t?FAKE-0?[32m'));
  assert.ok(hostile.includes('- Cenários: ... +2 cenário(s)'));
  assert.ok(hostile.split('\n').every((line) => line.length <= 260));
  assert.ok(hostile.includes('…'));

  const empty = formatHumanSealSummary({
    demand: '   ',
    authorizedPaths: [],
    scenarioCount: 0,
    contractData: null,
  });
  assert.ok(!empty.includes('- Demanda:'));
  assert.ok(!empty.includes('- AC-'));
  assert.ok(!empty.includes('Cenários: ...'));
});

test('AC-2 protocol_manifest orienta 5-tupla [kind,title,given,when,then] em CONTRACT_INSUFFICIENT_SCENARIOS', () => {
  const hint = resolveContractFixHint('CONTRACT_INSUFFICIENT_SCENARIOS');
  assert.equal(typeof hint, 'string');
  assert.ok(hint.includes('[kind,title,given,when,then]'));
  assert.ok(hint.includes('main|failure|boundary|invariant'));
  assert.equal(hint.includes('[title,given,when,then]'), false);
});

test('AC-3 preinjectedEnvelopeText preservado em brief_injection sem módulo morto host_history', () => {
  const envelope = { protocol: 'aegis.protocol.v2', state: 'BRIEF_READY', action: { id: 'submit_decision' } };
  const rendered = preinjectedEnvelopeText('# Brief', envelope);
  assert.ok(rendered.startsWith('# Brief\n\n'));
  assert.ok(rendered.includes('[AEGIS_ENVELOPE] '));
  assert.ok(rendered.includes(JSON.stringify(envelope)));
  assert.equal(existsSync(resolve(import.meta.dirname, '../../lib/host_history.mjs')), false);
});
