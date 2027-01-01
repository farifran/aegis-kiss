import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { canonicalJson } from '../../../lib/canonical_json.mjs';
import { buildCheckReport } from '../../../lib/check_report.mjs';
import { hasFreshCheckPassStamp } from '../../../lib/check_stamp.mjs';
import { resolveAegisCommand } from '../../../lib/command_name.mjs';
import { readContractVerificationStamp, readReviewStamp } from '../../../lib/contract_verifier.mjs';
import { buildDiscoveryAssessment } from '../../../lib/discovery_assessment.mjs';
import { formatHumanSealSummary, readTerminalConfirmation } from '../../../lib/human_seal.mjs';
import { CONTRACT_STAMP_SCHEMA, REVIEW_STAMP_SCHEMA } from '../../../lib/protocol_manifest.mjs';
import { parseGitPorcelainZ } from '../../../lib/review_delta.mjs';
import { checkScenarioCoverage } from '../../../lib/scenario_trace.mjs';
import { runStaticChecks } from '../../../lib/static_checks.mjs';
import { createWorkspaceTsResolver } from '../../../lib/ts_resolver.mjs';
import { normalizeAllowPaths } from '../../../lib/workspace_observer.mjs';
import { commitAll, initGitRepo } from '../_helpers.mjs';

function tempRepo(prefix) {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

test('batch2 A3: porcelain rename guarda previousPath e funde statuses[] do mesmo caminho', () => {
  const output = 'RM src/new.ts\0src/old.ts\0 M src/new.ts\0UU src/conflict.ts\0?? src/untracked.ts\0';
  const { entries, untrackedFiles } = parseGitPorcelainZ(output);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get('src/new.ts')?.previousPath, 'src/old.ts');
  assert.deepEqual(byPath.get('src/new.ts')?.statuses, ['RM', ' M']);
  assert.equal(byPath.get('src/new.ts')?.status, 'RM');
  assert.equal(byPath.get('src/old.ts')?.deleted, true);
  assert.deepEqual(byPath.get('src/conflict.ts')?.statuses, ['UU']);
  assert.ok(untrackedFiles.has('src/untracked.ts'));
});

test('batch2 A11: report usa nomes crus -z e merge lista delta do primeiro pai', () => {
  const repo = tempRepo('aegis-batch2-a11-');
  try {
    writeFileSync(resolve(repo, 'base.txt'), 'base\n');
    writeFileSync(resolve(repo, 'bad name.txt'), 'evil\n');
    initGitRepo(repo);
    const rootReport = buildCheckReport({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      lastCheckPath: resolve(repo, '.harness/runtime/last-check.json'),
      reviewStampPath: resolve(repo, '.harness/runtime/contract-review.json'),
    });
    assert.deepEqual([...rootReport.head.files].sort(), ['bad name.txt', 'base.txt']);
    assert.equal(parseGitPorcelainZ('?? bad\nname.txt\0').untrackedFiles.has('bad\nname.txt'), true);
    execFileSync('git', ['checkout', '-qb', 'feat'], { cwd: repo });
    writeFileSync(resolve(repo, 'feat.txt'), 'feat\n');
    commitAll(repo, 'feat');
    execFileSync('git', ['checkout', '-q', '-'], { cwd: repo });
    writeFileSync(resolve(repo, 'main.txt'), 'main\n');
    commitAll(repo, 'main2');
    execFileSync('git', ['merge', '-q', '--no-ff', 'feat', '-m', 'merge'], { cwd: repo });
    const mergeReport = buildCheckReport({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      lastCheckPath: resolve(repo, '.harness/runtime/last-check.json'),
      reviewStampPath: resolve(repo, '.harness/runtime/contract-review.json'),
    });
    assert.deepEqual(mergeReport.head.files, ['feat.txt']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch2 A5: campos consumidos do selo com tipo errado invalidam sem coerção', () => {
  const repo = tempRepo('aegis-batch2-a5-');
  try {
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    const digest = 'a'.repeat(64);
    const base = {
      schema: CONTRACT_STAMP_SCHEMA,
      contractSemanticDigest: digest,
      contractDigest: digest,
      sourceRoots: ['src'],
      authorizedPaths: ['src/a.ts'],
      scenarioIds: ['AC-1'],
      risk: 'normal',
      architectureDigest: 'b'.repeat(64),
      baseCommitSha: null,
    };
    writeFileSync(stampPath, JSON.stringify(base));
    assert.ok(readContractVerificationStamp(stampPath, { repositoryRoot: repo }));
    for (const patch of [
      { authorizedPaths: [42] },
      { sourceRoots: 'src' },
      { baseCommitSha: 42 },
      { architectureDigest: 42 },
      { scenarioIds: [1] },
    ]) {
      writeFileSync(stampPath, JSON.stringify({ ...base, ...patch }));
      assert.equal(readContractVerificationStamp(stampPath, { repositoryRoot: repo }), null, JSON.stringify(patch));
    }
    const reviewPath = resolve(repo, '.harness/runtime/contract-review.json');
    writeFileSync(reviewPath, JSON.stringify({
      schema: REVIEW_STAMP_SCHEMA, verdict: 'PASS', contractSemanticDigest: digest, reviewDigest: 123,
    }));
    assert.equal(readReviewStamp(reviewPath, { repositoryRoot: repo }), null);
    // Carimbo de check com digest fora do formato nunca é fresco.
    const lastCheckPath = resolve(repo, '.harness/runtime/last-check.json');
    writeFileSync(lastCheckPath, JSON.stringify({
      schema: 'aegis.check_pass.v3', validatorVersion: 1, stateDigest: 'deadbeef',
      treeSha: 'c'.repeat(40), contractSemanticDigest: digest, architectureDigest: digest,
      headSha: 'd'.repeat(40), baseCommitSha: null,
    }));
    assert.equal(hasFreshCheckPassStamp({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      contractVerifiedPath: stampPath,
      stampPath: lastCheckPath,
    }), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch2 A12: EOF e SIGINT cancelam sem pendurar; resumo sanitiza e capa', async () => {
  const mkStreams = () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    return { input, output };
  };
  {
    const { input, output } = mkStreams();
    const signalSource = new EventEmitter();
    const pending = readTerminalConfirmation({ input, output, prompt: '? ', signalSource });
    input.end();
    assert.equal(await pending, '');
    assert.equal(signalSource.listenerCount('SIGINT'), 0);
  }
  {
    const { input, output } = mkStreams();
    const signalSource = new EventEmitter();
    const pending = readTerminalConfirmation({ input, output, prompt: '? ', signalSource });
    signalSource.emit('SIGINT');
    assert.equal(await pending, '');
    assert.equal(signalSource.listenerCount('SIGINT'), 0);
  }
  {
    const { input, output } = mkStreams();
    const pending = readTerminalConfirmation({ input, output, prompt: '? ', signalSource: new EventEmitter() });
    input.end('s\n');
    assert.equal(await pending, 's');
  }
  const summary = formatHumanSealSummary({
    authorizedPaths: ['src/a\nFAKE [s/N]: s', `src/${'x'.repeat(200)}`],
    warnings: ['w1\nFAKE', ...Array.from({ length: 7 }, () => 'w')],
    scenarioCount: 1,
    risk: 'high',
  });
  assert.ok(!summary.includes('\nFAKE'));
  assert.ok(summary.includes('src/a?FAKE'));
  assert.ok(summary.includes('+3 aviso(s)'));
  assert.ok(summary.split('\n').every((line) => line.length <= 260));
});

test('batch2 C2: static_checks ordem undeclared->forbidden, teste pula forbidden, segredo separado', () => {
  const repo = tempRepo('aegis-batch2-c2-');
  try {
    mkdirSync(resolve(repo, 'src/domain'), { recursive: true });
    mkdirSync(resolve(repo, 'src/ui'), { recursive: true });
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: {} }));
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), [
      '# Arquitetura',
      '- `DOMAIN-ISOLATION` [hard] [forbid-import: src/domain/ -> src/ui/]: Domínio puro.',
      '',
    ].join('\n'));
    writeFileSync(resolve(repo, 'src/ui/view.mjs'), 'export const view = 1;\n');
    writeFileSync(resolve(repo, 'src/domain/order.mjs'), [
      "import pad from 'left-pad';",
      "import { view } from '../ui/view.mjs';",
      'export const order = [pad, view];',
      '',
    ].join('\n'));
    writeFileSync(resolve(repo, 'src/domain/order.test.mjs'), [
      "import pad from 'left-pad';",
      "import { view } from '../ui/view.mjs';",
      'export const t = [pad, view];',
      '',
    ].join('\n'));
    const { violations } = runStaticChecks({ repositoryRoot: repo, existingRoots: ['src'] });
    const undeclaredIdx = violations.findIndex((v) => v.startsWith('undeclared_import') && v.includes('order.mjs'));
    const forbiddenIdx = violations.findIndex((v) => v.includes('DOMAIN-ISOLATION'));
    assert.ok(undeclaredIdx >= 0 && forbiddenIdx > undeclaredIdx, violations.join(' | '));
    assert.ok(violations.some((v) => v.startsWith('undeclared_import') && v.includes('order.test.mjs')));
    assert.ok(!violations.some((v) => v.includes('DOMAIN-ISOLATION') && v.includes('order.test.mjs')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch2 C4: normalizeAllowPaths modos first/collect/filter preservam ordem', () => {
  const repo = tempRepo('aegis-batch2-c4-');
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    const base = { repositoryRoot: repo, sourceRoots: ['src'], protectedPaths: [] };
    const allowPaths = ['src/a.ts', 'outside.ts', 'src/b.ts', '../escape.ts'];
    assert.deepEqual(normalizeAllowPaths({ ...base, allowPaths, mode: 'first' }),
      { normalized: ['src/a.ts'], invalid: ['outside.ts'] });
    assert.deepEqual(normalizeAllowPaths({ ...base, allowPaths, mode: 'collect' }),
      { normalized: ['src/a.ts', 'src/b.ts'], invalid: ['outside.ts', '../escape.ts'] });
    assert.deepEqual(normalizeAllowPaths({ ...base, allowPaths, mode: 'filter' }),
      { normalized: ['src/a.ts', 'src/b.ts'], invalid: [] });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch2 D3: ts_resolver sem cache entre chamadas, snapshotDigest ignorado', () => {
  const files = {
    'src/a.ts': 'export const value = 1;\n',
    'src/b.ts': "import { value } from './a';\nexport const use = value;\n",
  };
  const observedTextPaths = Object.keys(files).sort();
  const sourceBytesByPath = new Map(observedTextPaths.map((p) => [p, Buffer.from(files[p], 'utf8')]));
  const first = createWorkspaceTsResolver({ observedTextPaths, sourceBytesByPath, snapshotDigest: 'snap' });
  const second = createWorkspaceTsResolver({ observedTextPaths, sourceBytesByPath, snapshotDigest: 'snap' });
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.deepEqual(second.findReferenceLines('value', 'src/a.ts', 'src/b.ts'), [1, 2]);
});

test('batch2 D7: cenário casa/strip com fronteiras inalteradas', () => {
  const ok = [];
  checkScenarioCoverage({
    scenarios: 1, scenarioIds: ['AC-1'], entries: ['AC_1: soma valores'], contextLabel: 'x', target: ok,
  });
  assert.deepEqual(ok, []);
  const missing = [];
  checkScenarioCoverage({
    scenarios: 1, scenarioIds: ['AC-1'], entries: ['XAC-1 soma', 'AC-12 soma', 'AC-1_2 soma'], contextLabel: 'x', target: missing,
  });
  assert.equal(missing.length, 1);
  assert.ok(missing[0].includes('AC-1'));
});

test('batch2 D9: canonical lança em não-finito/bigint/função/símbolo/não-plano/circular, undefined segue JSON', () => {
  assert.equal(canonicalJson({ b: undefined, a: [undefined, 1] }), '{"a":[null,1]}');
  const shared = { x: 1 };
  assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}');
  assert.equal(canonicalJson(Object.create(null)), '{}');
  const circular = {};
  circular.self = circular;
  class Widget { constructor() { this.x = 1; } }
  for (const value of [NaN, Infinity, -Infinity, 10n, () => {}, Symbol('s'), new Date(0), new Map(), new Widget(), circular, { nested: [NaN] }]) {
    assert.throws(() => canonicalJson(value), /canonical_json_unsupported/u);
  }
});

test('batch2 D11: discovery normaliza arrays e funde candidato duplicado pelo melhor', () => {
  const assessment = buildDiscoveryAssessment({
    discovery: { status: 'OK', ignoredEntries: 'nope' },
    excerptedPaths: 'src/a.ts',
    candidateDetails: [
      { path: 'src/a.ts', role: 'considered', score: 1, anchors: ['x'] },
      { path: 'src/a.ts', role: 'selected', score: 0, anchors: ['y'] },
      { path: 'src/a.ts', role: 'next', score: 5, anchors: 'z' },
      { path: 42, role: 'selected' },
      { path: 'src/b.ts', role: 'bogus', score: NaN },
    ],
    referencedPathsNotDiscovered: 'src/c.ts',
    previousCandidatePaths: ['src/a.ts', 7],
    structuralScans: null,
    nonAstCodeExts: 'ts',
  });
  assert.deepEqual(assessment.candidates, [
    { path: 'src/a.ts', role: 'selected', anchors: ['previous_brief_scope', 'x', 'y'] },
    { path: 'src/b.ts', role: 'considered', anchors: [] },
  ]);
  assert.equal(buildDiscoveryAssessment(null).status, 'UNKNOWN');
});

test('batch2 D13: command_name só npx com segmentos exatos node_modules/@farifran/aegis', () => {
  assert.equal(resolveAegisCommand('file:///x/node_modules/@farifran/aegis/lib/lib/command_name.mjs'), 'npx @farifran/aegis');
  assert.equal(resolveAegisCommand('file:///x/node_modules/.pnpm/@farifran+aegis@0.1.0/node_modules/@farifran/aegis/lib/c.mjs'), 'npx @farifran/aegis');
  assert.equal(resolveAegisCommand('file:///x/node_modules/foo/lib/command_name.mjs'), './aegis');
  assert.equal(resolveAegisCommand('file:///x/node_modules/@farifran/aegis-evil/lib/c.mjs'), './aegis');
  assert.equal(resolveAegisCommand('file:///home/node_modules/repo/lib/c.mjs'), './aegis');
  assert.equal(resolveAegisCommand('not a url'), './aegis');
});
