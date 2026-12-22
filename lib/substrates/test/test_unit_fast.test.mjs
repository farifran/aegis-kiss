import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest, compareCodeUnits, escapeRegex, isPlainObject } from '../../lib/canonical_json.mjs';
import { parseBriefArgs, parseCheckArgs, parseRecordReviewArgs, parseVerifyContractArgs, parseViewArgs } from '../../lib/cli_args.mjs';
import { escapeHtml, renderViewerHtml, summarizeViewerSnapshot, viewerArtifacts } from '../../lib/viewer.mjs';
import { hasPackageJsonDependencyChange, isDependencyManifestPath } from '../../lib/dependency_guard.mjs';
import { preinjectedEnvelopeText, stubSupersededEnvelopes } from '../../lib/host_history.mjs';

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

test('unit: host stub compacta brief pré-injetado e act consumido, envelopes íntegros', () => {
  const env = (state, action) => ({ protocol: 'aegis.protocol.v2', state, actor: 'model', action: { id: action, inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }, errors: [], revision: 'r'.repeat(64) });
  const messages = [
    { role: 'user', content: preinjectedEnvelopeText('# Brief grande '.repeat(50), env('BRIEF_READY', 'submit_decision')) },
    { role: 'assistant', tool_calls: [{ id: '1', function: { name: 'aegis_act', arguments: JSON.stringify({ action: 'submit_decision', revision: 'r'.repeat(64), payload: { scope: ['x'.repeat(500)] } }) } }] },
    { role: 'tool', tool_call_id: '1', content: JSON.stringify(env('SEAL_REQUIRED', 'human_seal')) },
    { role: 'assistant', tool_calls: [{ id: '2', function: { name: 'read', arguments: '{"path":"src/a.mjs"}' } }] },
    { role: 'tool', tool_call_id: '2', content: 'código do produto' },
    { role: 'tool', tool_call_id: '3', content: JSON.stringify({ ...env('READY', 'close'), errors: [{ code: 'CHECK_FAILED', summary: 'detalhe' }] }) },
  ];
  const stubbed = stubSupersededEnvelopes(messages);
  assert.ok(stubbed[0].content.length < 220 && stubbed[0].content.includes('"superseded":true'));
  assert.ok(!stubbed[0].content.includes('Brief grande'));
  assert.deepEqual(JSON.parse(stubbed[1].tool_calls[0].function.arguments), { action: 'submit_decision', superseded: true });
  assert.equal(stubbed[2].content, messages[2].content, 'envelope de ferramenta substituído fica íntegro (cache estável)');
  assert.equal(stubbed[4], messages[4], 'resultado de produto intacto');
  assert.equal(stubbed[5].content, messages[5].content, 'envelope vigente íntegro com diagnóstico');
  assert.equal(stubSupersededEnvelopes([messages[5]])[0].content, messages[5].content, 'único envelope não stuba');
  assert.deepEqual(stubSupersededEnvelopes([{ role: 'user', content: 'oi' }]), [{ role: 'user', content: 'oi' }]);

  // Nota do host após o JSON do envelope não pode esconder o envelope:
  // era o que adiava o stub do brief até um observe tardio (bust caro).
  const withHostNote = [
    messages[0],
    messages[1],
    { role: 'tool', tool_call_id: '1', content: `${JSON.stringify(env('IMPLEMENTING', 'close'))}\n[HARNESS] selo humano aplicado.` },
  ];
  const stubbedEarly = stubSupersededEnvelopes(withHostNote);
  assert.ok(stubbedEarly[0].content.includes('"superseded":true') && !stubbedEarly[0].content.includes('Brief grande'));
  assert.equal(stubbedEarly[2].content, withHostNote[2].content);

  // Histórico já grande: reescrever estoura o cache de prefixo e custa
  // mais que reenviar o brief via cache; histórico fica append-only.
  const largeHistory = [
    messages[0],
    { role: 'tool', tool_call_id: '9', content: 'x'.repeat(45_000) },
    { role: 'tool', tool_call_id: '1', content: JSON.stringify(env('IMPLEMENTING', 'close')) },
  ];
  assert.equal(stubSupersededEnvelopes(largeHistory), largeHistory, 'histórico grande não é reescrito');
});
