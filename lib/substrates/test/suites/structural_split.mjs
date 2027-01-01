import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { canonicalDigest, canonicalJson } from '../../../lib/canonical_json.mjs';
import { writeContractVerificationStamp } from '../../../lib/contract_verifier.mjs';
import {
  collectAddedLinesByFile,
  inspectFileForDiffGuard,
  parseUnifiedDiffAddedLines,
  runDiffGuard,
} from '../../../lib/diff_guard.mjs';
import * as productCheckerModule from '../../../lib/product_checker.mjs';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { checkGitScope, classifyChangedScopeEntries, isReviewerConfigOnlyChange } from '../../../lib/scope_guard.mjs';
import {
  codeFilePattern,
  collectFilesMatching,
  ignoredCheckDirs,
  pythonFilePattern,
  runStaticChecks,
} from '../../../lib/static_checks.mjs';
import { ignoredDirectoryNames, isScopeIgnoredPath } from '../../../lib/workspace_observer.mjs';
import { inspectTestFileAssertions } from '../../../lib/workspace_skeleton.mjs';
import { contractData, initGitRepo, rootDir, writeContractFixture } from '../_helpers.mjs';

test('AC-1: static_checks.mjs e diff_guard.mjs detectam violações, respeitam fronteiras e falham fechado', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-split-ac1-'));
  try {
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    mkdirSync(resolve(dir, 'src/node_modules'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'split-ac1', dependencies: { declaredpkg: '1.0.0' } }));
    writeFileSync(resolve(dir, 'src/ok.mjs'), "import { readFileSync } from 'node:fs';\nimport 'declaredpkg';\nexport const ok = Boolean(readFileSync);\n");
    writeFileSync(resolve(dir, 'src/node_modules/ignored.mjs'), "import 'phantom-pkg';\n");
    symlinkSync(resolve(dir, 'src/ok.mjs'), resolve(dir, 'src/link.mjs'));

    assert.deepEqual(collectFilesMatching(resolve(dir, 'inexistente'), () => true), []);
    const collected = collectFilesMatching(resolve(dir, 'src'), (f) => codeFilePattern.test(f));
    assert.equal(collected.length, 1, 'deve ignorar node_modules e symlinks');
    assert.equal(ignoredCheckDirs.has('node_modules'), true);
    assert.equal(pythonFilePattern.test('src/mod.py'), true);

    assert.deepEqual(runStaticChecks({ repositoryRoot: dir, existingRoots: [] }), { ok: true, violations: [] });
    const cleanStatic = runStaticChecks({ repositoryRoot: dir, existingRoots: ['src'] });
    assert.equal(cleanStatic.ok, true, `fixture limpo deve passar, got: ${JSON.stringify(cleanStatic.violations)}`);

    const fakeToken = `${'ghp'}_${'A'.repeat(32)}`;
    writeFileSync(resolve(dir, 'src/bad.mjs'), [
      "import 'undeclared-ghost';",
      `export const token = '${fakeToken}';`,
    ].join('\n') + '\n');
    const badStatic = runStaticChecks({ repositoryRoot: dir, existingRoots: ['src'] });
    assert.equal(badStatic.ok, false);
    assert.ok(badStatic.violations.some((v) => v.includes("undeclared_import: 'undeclared-ghost' em src/bad.mjs")));
    assert.ok(badStatic.violations.some((v) => v.includes('hardcoded_secret detectado em src/bad.mjs:L2')));

    const failClosed = runDiffGuard({ repositoryRoot: dir, addedByFile: null, diffError: 'git diff indisponível' });
    assert.equal(failClosed.ok, false);
    assert.deepEqual(failClosed.violations, ['diff_guard: git diff indisponível']);
    assert.deepEqual(runDiffGuard({ repositoryRoot: dir, addedByFile: null }), { ok: true, violations: [] });
    assert.deepEqual(runDiffGuard({ repositoryRoot: dir, addedByFile: new Map() }), { ok: true, violations: [] });

    const parsed = new Map();
    parseUnifiedDiffAddedLines('', parsed);
    assert.equal(parsed.size, 0);
    parseUnifiedDiffAddedLines([
      '+++ b/src/guard.ts',
      '@@ -0,0 +2,2 @@',
      '+// eslint-disable',
      '+// @ts-ignore',
      '+++ b/src/guard.py',
      '@@ -0,0 +1,2 @@',
      '+x = 1  # noqa',
      '+y = "# noqa"',
    ].join('\n'), parsed);
    assert.deepEqual([...(parsed.get('src/guard.ts') ?? [])], [2, 3]);
    assert.deepEqual([...(parsed.get('src/guard.py') ?? [])], [1, 2]);

    writeFileSync(resolve(dir, 'src/guard.ts'), [
      '// eslint-disable-next-line no-console',
      '// eslint-disable',
      '// @ts-ignore',
      'export const v = 1;',
    ].join('\n') + '\n');
    writeFileSync(resolve(dir, 'src/guard.py'), [
      'x = 1  # noqa',
      'y = "# noqa"',
      'z = 2  # type: ignore',
    ].join('\n') + '\n');

    const diffRes = runDiffGuard({ repositoryRoot: dir, addedByFile: parsed });
    assert.equal(diffRes.ok, false);
    assert.ok(diffRes.violations.some((v) => v.includes('src/guard.ts:L2')));
    assert.ok(diffRes.violations.some((v) => v.includes('src/guard.ts:L3')));
    assert.ok(diffRes.violations.some((v) => v.includes('src/guard.py:L1')));
    assert.equal(diffRes.violations.some((v) => v.includes('src/guard.py:L2')), false, 'string literal não pode virar falso positivo');
    assert.equal(diffRes.violations.some((v) => v.includes('src/guard.py:L3')), false, 'linha não adicionada não pode ser sinalizada');

    const missingViolations = [];
    inspectFileForDiffGuard(dir, 'src/nao_existe.ts', missingViolations, null);
    assert.deepEqual(missingViolations, []);

    const emptyAdded = collectAddedLinesByFile({ repositoryRoot: dir, targets: [] });
    assert.equal(emptyAdded.ok, true);
    assert.equal(emptyAdded.addedByFile.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function assertAuthorizedScopeAndProductCheck(gitDir) {
  const contractPath = resolve(gitDir, '.harness/runtime/contract.md');
  const data = contractData({
    scope: ['Validar scope_guard sob contrato selado.'],
    authorizedFiles: ['src/ok.mjs', 'src/ok.test.mjs'],
    scenarios: [
      ['soma', 'dois inteiros.', 'add é chamado.', 'retorna a soma.'],
      ['produto', 'dois inteiros incluindo zero.', 'mul é chamado.', 'retorna o produto.'],
    ],
  });
  writeContractFixture(contractPath, data);
  await writeContractVerificationStamp({
    stampPath: resolve(gitDir, '.harness/runtime/contract-verified.json'),
    contractData: data,
    sourceRoots: ['src'],
    authorizedPaths: ['src/ok.mjs', 'src/ok.test.mjs'],
    baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitDir, encoding: 'utf8' }).trim(),
  });

  writeFileSync(resolve(gitDir, 'src/ok.mjs'), 'export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
  const okScope = checkGitScope({ repositoryRoot: gitDir, contractPath, sourceRoots: ['src'] });
  assert.equal(okScope.ok, true, `esperado scope PASS, got: ${JSON.stringify(okScope.violations)}`);
  assert.deepEqual(okScope.changedProductFiles, ['src/ok.mjs']);

  const fullCheck = runProductCheck({
    repositoryRoot: gitDir,
    contractPath,
    sourceRoots: ['src'],
    skipLint: true,
    skipTypecheck: true,
  });
  assert.equal(fullCheck.results.find((r) => r.name === 'scope')?.ok, true);
}

test('AC-2: scope_guard.mjs bloqueia sem git, --allow inválido, symlink e aprova alteração autorizada', async () => {
  const noGitDir = mkdtempSync(resolve(tmpdir(), 'aegis-split-ac2-nogit-'));
  const gitDir = mkdtempSync(resolve(tmpdir(), 'aegis-split-ac2-git-'));
  try {
    mkdirSync(resolve(noGitDir, 'src'), { recursive: true });
    const noGitScope = checkGitScope({
      repositoryRoot: noGitDir,
      contractPath: resolve(noGitDir, '.harness/runtime/contract.md'),
      sourceRoots: ['src'],
    });
    assert.equal(noGitScope.ok, false);
    assert.ok(noGitScope.violations.some((v) => v.includes('Repositório git ausente')));

    const noGitProduct = runProductCheck({
      repositoryRoot: noGitDir,
      contractPath: resolve(noGitDir, '.harness/runtime/contract.md'),
      sourceRoots: ['src'],
    });
    assert.equal(noGitProduct.ok, false);
    assert.equal(noGitProduct.results.find((r) => r.name === 'scope')?.ok, false);

    mkdirSync(resolve(gitDir, 'src'), { recursive: true });
    mkdirSync(resolve(gitDir, '.harness/config'), { recursive: true });
    mkdirSync(resolve(gitDir, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(gitDir, 'package.json'), JSON.stringify({
      name: 'split-ac2',
      type: 'module',
      scripts: { test: 'node --test src/ok.test.mjs' },
    }));
    writeFileSync(resolve(gitDir, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(gitDir, 'src/ok.mjs'), 'export const add = (a, b) => a + b;\n');
    writeFileSync(resolve(gitDir, 'src/ok.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './ok.mjs';",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); });",
    ].join('\n') + '\n');
    initGitRepo(gitDir);

    const badAllow = checkGitScope({
      repositoryRoot: gitDir,
      contractPath: resolve(gitDir, '.harness/runtime/contract.md'),
      sourceRoots: ['src'],
      allowPaths: ['package.json', 'src'],
    });
    assert.equal(badAllow.ok, false);
    assert.ok(badAllow.violations.some((v) => v.includes('--allow inválido fora da fronteira') && v.includes('package.json')));
    assert.ok(badAllow.violations.some((v) => v.includes('--allow inválido fora da fronteira') && v.includes('src')));

    symlinkSync(resolve(gitDir, 'src/ok.mjs'), resolve(gitDir, 'src/bad-link.mjs'));
    const symlinkViolations = [];
    classifyChangedScopeEntries({
      repositoryRoot: gitDir,
      changedEntries: [{ path: 'src/bad-link.mjs', deleted: false }],
      sourceRoots: ['src'],
      protectedPaths: [],
      normalizedOutside: new Set(),
      authorizedPaths: ['src/bad-link.mjs'],
      allowActive: true,
      violations: symlinkViolations,
    });
    assert.ok(symlinkViolations.some((v) => v.includes('SYMLINK proibido na fronteira de produto: src/bad-link.mjs')));
    rmSync(resolve(gitDir, 'src/bad-link.mjs'));

    await assertAuthorizedScopeAndProductCheck(gitDir);
  } finally {
    rmSync(noGitDir, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
  }
});

test('AC-3: product_checker.mjs preserva 100% dos exports públicos e fica abaixo de 1550 linhas', () => {
  const expectedExports = [
    'clearCheckPassStamp',
    'collectReviewDeltaPacket',
    'computeCheckStateFingerprint',
    'describeLocalNodeRuntime',
    'evaluateFreshCheckPassStamp',
    'formatCheckReport',
    'formatProjectAuditSummary',
    'hasFreshCheckPassStamp',
    'listDirtyPathsOutsideProduct',
    'readFreshScenarioTrace',
    'runProductCheck',
    'runProjectAudit',
    'testStepTimeoutMs',
    'verifyStagedCheckPass',
    'writeCheckPassStamp',
  ];
  assert.deepEqual(Object.keys(productCheckerModule).sort(), expectedExports);

  const checkerLines = readFileSync(resolve(rootDir, 'lib/lib/product_checker.mjs'), 'utf8').split('\n').length;
  assert.ok(checkerLines < 1550, `product_checker.mjs deveria ter < 1550 linhas, tem ${checkerLines}`);
});

test('AC-4: test_discovery_and_cli.test.mjs fica abaixo de 6800 linhas e importa integralmente as 5 novas suítes', () => {
  const mainTestPath = resolve(rootDir, 'lib/substrates/test/test_discovery_and_cli.test.mjs');
  const mainSource = readFileSync(mainTestPath, 'utf8');
  const mainLines = mainSource.split('\n').length;
  assert.ok(mainLines < 6800, `test_discovery_and_cli.test.mjs deveria ter < 6800 linhas, tem ${mainLines}`);

  const newSuites = [
    'polyglot_and_ast.mjs',
    'delta_and_reports.mjs',
    'security_and_fs.mjs',
    'audit_and_guards.mjs',
    'structural_split.mjs',
  ];
  for (const suite of newSuites) {
    assert.ok(mainSource.includes(`await import('./suites/${suite}');`), `import ausente para ./suites/${suite}`);
    const suitePath = resolve(rootDir, 'lib/substrates/test/suites', suite);
    const inspection = inspectTestFileAssertions(`lib/substrates/test/suites/${suite}`, readFileSync(suitePath, 'utf8'), { includeCounts: true });
    assert.ok(inspection.testCaseCount > 0, `suíte ${suite} deve ter testCaseCount > 0`);
    assert.ok(inspection.validAssertionCount > 0, `suíte ${suite} deve ter validAssertionCount > 0`);
  }
});

test('AC-4: D6 bin/aegis.mjs é executável como bin/aegis_mcp.mjs', () => {
  for (const bin of ['bin/aegis.mjs', 'bin/aegis_mcp.mjs']) {
    const abs = resolve(rootDir, bin);
    const mode = statSync(abs).mode;
    if (process.platform !== 'win32') {
      assert.notEqual(mode & 0o111, 0, `${bin} sem bit de execução`);
    }
    const launched = spawnSync(process.execPath, [abs, '--help'], { cwd: rootDir, encoding: 'utf8' });
    assert.equal(launched.error, undefined, `${bin} não iniciou: ${launched.error}`);
    assert.notEqual(launched.status, null, `${bin} não executou`);
  }
});

test('AC-5: C1 canonicalJson reusado, C5 ignored dirs em cópias e C9 diff_guard sem IO desnecessário', () => {
  // C1: canonicalJson é a fonte única (ordem de chaves não importa, digest bate).
  assert.equal(canonicalJson({ b: 1, a: { d: [2], c: 3 } }), canonicalJson({ a: { c: 3, d: [2] }, b: 1 }));
  assert.equal(canonicalDigest({ a: 1 }), canonicalDigest({ a: 1 }));

  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-c1c5c9-'));
  try {
    // C1 no uso real: só independentReviewerId muda (com chaves reordenadas).
    mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'], nested: { z: 1, a: 2 }, independentReviewerId: 'rev-1',
    }));
    initGitRepo(dir, { add: ['.'], message: 'base' });
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({
      independentReviewerId: 'rev-2', nested: { a: 2, z: 1 }, sourceRoots: ['src'],
    }));
    assert.equal(isReviewerConfigOnlyChange(dir, '.harness/config/project.json'), true);
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['lib'], nested: { a: 2, z: 1 }, independentReviewerId: 'rev-2',
    }));
    assert.equal(isReviewerConfigOnlyChange(dir, '.harness/config/project.json'), false);

    // C5: lista fonte única congelada; ignoredCheckDirs é cópia (mutar não vaza)
    // e o conjunto de escopo continua distinto (sem .github/.harness/.agents).
    assert.equal(Object.isFrozen(ignoredDirectoryNames), true);
    assert.deepEqual([...ignoredCheckDirs].sort(), [...ignoredDirectoryNames].sort());
    ignoredCheckDirs.add('diretorio-so-do-teste');
    try {
      assert.equal(ignoredDirectoryNames.includes('diretorio-so-do-teste'), false);
    } finally {
      ignoredCheckDirs.delete('diretorio-so-do-teste');
    }
    assert.equal(isScopeIgnoredPath('node_modules/pkg/index.js'), true);
    assert.equal(isScopeIgnoredPath('.github/workflows/ci.yml'), false);
    assert.equal(isScopeIgnoredPath('.harness/config/project.json'), false);
    assert.equal(ignoredDirectoryNames.includes('.github'), true);

    // C9: diretório no lugar do arquivo explodiria na leitura (EISDIR);
    // não-alvo e conjunto vazio pulam o IO, null preserva inspeção total.
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    mkdirSync(resolve(dir, 'src/notas.txt'), { recursive: true });
    mkdirSync(resolve(dir, 'src/codigo.ts'), { recursive: true });
    const violations = [];
    inspectFileForDiffGuard(dir, 'src/notas.txt', violations, null);
    inspectFileForDiffGuard(dir, 'src/codigo.ts', violations, new Set());
    assert.deepEqual(violations, []);
    assert.throws(() => inspectFileForDiffGuard(dir, 'src/codigo.ts', [], null));
    writeFileSync(resolve(dir, 'src/real.ts'), '// eslint-disable\n');
    const realViolations = [];
    inspectFileForDiffGuard(dir, 'src/real.ts', realViolations, null);
    assert.equal(realViolations.length, 1);
    const emptySetViolations = [];
    inspectFileForDiffGuard(dir, 'src/real.ts', emptySetViolations, new Set());
    assert.deepEqual(emptySetViolations, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
