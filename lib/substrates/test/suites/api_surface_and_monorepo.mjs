import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildApiSurfaceStage,
  diffPublicApiSurface,
  evaluateApiSurfaceDiff,
  extractAcknowledgedApiBreaks,
  extractPublicApiSurface,
} from '../../../lib/api_surface.mjs';
import { findForbiddenImportViolations, loadArchitectureRules } from '../../../lib/architecture_rules.mjs';
import { buildCheckReport, formatCheckReportMarkdown } from '../../../lib/check_report.mjs';
import {
  collectWorkspacePackageMap,
  findNearestPackageConfigDir,
  loadRepoRelativeTsconfigAliases,
} from '../../../lib/monorepo_context.mjs';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { createWorkspaceTsResolver } from '../../../lib/ts_resolver.mjs';
import { commitAll, contractData, writeContractFixture, git, humanEnvFor, initGitRepo, runAegisCli, sealContractInTest, writeContractInRepo, writeFileDeep } from '../_helpers.mjs';

async function sealRepoContract(repoDir, data, reviewerArgs = []) {
  writeContractInRepo(repoDir, data);
  const env = humanEnvFor(repoDir);
  const review = runAegisCli(repoDir, ['record-review', 'PASS', ...reviewerArgs], env);
  assert.equal(review.status, 0, `record-review falhou: ${review.stderr}`);
  const verify = await sealContractInTest(repoDir, { env });
  assert.equal(verify.status, 0, `verify-contract falhou: ${verify.stderr || verify.stdout}`);
}

function buildApiContract({ riskLabel = 'alto', extraDecisions = [] }) {
  return contractData({
    scope: ['Ajuste controlado na API publica de src/api.mjs.'],
    authorizedFiles: ['src/api.mjs'],
    decisions: extraDecisions.map((line) => line.replace(/^-\s*/u, '')),
    risk: riskLabel === 'alto' ? 'high' : 'normal',
    scenarios: [
      ['comportamento principal', 'entrada valida', 'modulo executa', 'preserva contrato'],
      ['falha ou limite controlado', 'entrada invalida ou vazia', 'modulo executa', 'falha fechado sem corromper estado'],
    ],
  });
}

function createApiFixtureRepo() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-api-surface-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    independentReviewerId: 'external-reviewer',
    lintCommand: null,
    typecheckCommand: null,
    testCommand: null,
  }, null, 2));
  writeFileDeep(repo, 'src/api.mjs', [
    'export function compute(x) {',
    '  return x + 1;',
    '}',
    'export const VERSION = 1;',
    '',
  ].join('\n'));
  writeFileDeep(repo, 'src/api.test.mjs', 'export const fixtureTestPresent = true;\n');
  initGitRepo(repo, { message: 'base api commit' });
  git(repo, ['branch', 'base-ref']);
  return repo;
}

test('AC-1: API Surface Diff detecta remoção e troca de kind e aplica gate proporcional ao risco', async () => {
  const emptyDiff = evaluateApiSurfaceDiff({ repositoryRoot: tmpdir(), baseCommitSha: null, changedFiles: [] });
  assert.equal(emptyDiff.ok, true);
  assert.equal(emptyDiff.filesAnalyzed, 0);

  const beforeExports = extractPublicApiSurface('src/api.mjs', 'export function compute(x) { return x; }\nexport const VERSION = 1;\n');
  const afterKind = extractPublicApiSurface('src/api.mjs', 'export class compute {}\nexport const EXTRA = 2;\n');
  const unitDiff = diffPublicApiSurface({ file: 'src/api.mjs', beforeExports, afterExports: afterKind });
  assert.deepEqual(unitDiff.removed.map((e) => e.name), ['VERSION']);
  assert.deepEqual(unitDiff.added.map((e) => e.name), ['EXTRA']);
  assert.deepEqual(unitDiff.kindChanged, [{ file: 'src/api.mjs', name: 'compute', beforeKind: 'FUNCTION', afterKind: 'CLASS' }]);
  assert.deepEqual(
    extractAcknowledgedApiBreaks(['Quebra API: VERSION: aposentada', 'Remove export: src/api.mjs#compute: trocada por classe']),
    ['VERSION', 'src/api.mjs#compute'],
  );

  const repo = createApiFixtureRepo();
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');

    const highReviewArgs = ['--reviewer', 'external-reviewer', '--review-digest', 'a'.repeat(64)];

    // 1) Risco alto sem reconhecimento: bloqueia com API_SURFACE_BREAKING_CHANGE
    await sealRepoContract(repo, buildApiContract({ riskLabel: 'alto' }), highReviewArgs);
    writeFileDeep(repo, 'src/api.mjs', 'export class compute {}\nexport function extra() { return 2; }\n');
    const highBlocked = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(highBlocked.ok, false);
    const apiStage = highBlocked.results.find((r) => r.name === 'api_surface');
    assert.ok(apiStage, `Estágio api_surface ausente: ${JSON.stringify(highBlocked.results)}`);
    assert.equal(apiStage.ok, false);
    assert.equal(apiStage.code, 'API_SURFACE_BREAKING_CHANGE');
    assert.match(apiStage.fixHint ?? '', /Quebra API:/u);
    assert.equal(highBlocked.apiSurface?.breaking.length, 2);

    // 2) Risco alto com reconhecimento explícito: aprova
    git(repo, ['checkout', '--', 'src/api.mjs']);
    await sealRepoContract(repo, buildApiContract({
      riskLabel: 'alto',
      extraDecisions: [
        '- Quebra API: VERSION: removida intencionalmente na v2',
        '- Quebra API: compute: promovida para classe',
      ],
    }), highReviewArgs);
    writeFileDeep(repo, 'src/api.mjs', 'export class compute {}\nexport function extra() { return 2; }\n');
    const highAck = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(highAck.ok, true, `Esperado PASS com reconhecimento: ${JSON.stringify(highAck.results)}`);
    assert.equal(highAck.apiSurface?.acknowledged.length, 2);
    assert.equal(highAck.apiSurface?.breaking.length, 0);

    // 3) Adição pura em risco alto: aprova sem reconhecimento
    git(repo, ['checkout', '--', 'src/api.mjs']);
    await sealRepoContract(repo, buildApiContract({ riskLabel: 'alto' }), highReviewArgs);
    writeFileDeep(repo, 'src/api.mjs', 'export function compute(x) { return x + 1; }\nexport const VERSION = 1;\nexport function addedHelper() { return 9; }\n');
    const pureAdd = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(pureAdd.ok, true);
    assert.deepEqual(pureAdd.apiSurface?.added.map((e) => e.name), ['addedHelper']);

    // 4) Risco normal com quebra: emite aviso explícito sem bloquear
    git(repo, ['checkout', '--', 'src/api.mjs']);
    await sealRepoContract(repo, buildApiContract({ riskLabel: 'normal' }));
    writeFileDeep(repo, 'src/api.mjs', 'export function compute(x) { return x + 1; }\n');
    const normalWarn = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(normalWarn.ok, true);
    assert.ok(normalWarn.warnings.some((w) => w.includes('API surface (risco normal)')));

    // 5) Modo --ci --base: emite aviso explícito sem bloquear falsamente
    commitAll(repo, 'remove VERSION export');
    const ciRes = runProductCheck({ repositoryRoot: repo, contractPath, ci: true, baseRef: 'base-ref' });
    assert.equal(ciRes.ok, true, `Esperado PASS em --ci: ${JSON.stringify(ciRes.results)}`);
    assert.ok(ciRes.warnings.some((w) => w.includes('API surface (modo --ci)')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: report --json e --markdown incluem apiSurface determinístico e recibo válido em --ci --receipt', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-report-api-'));
  try {
    writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
      sourceRoots: ['src'],
      lintCommand: null,
      typecheckCommand: null,
      testCommand: null,
    }, null, 2));
    writeFileDeep(repo, 'ARCHITECTURE.md', '# Arch\n- RULE-1 [hard]: Regra base.\n');
    writeFileDeep(repo, 'src/mod.mjs', 'export const legacyFlag = true;\nexport function keepMe() { return 1; }\n');
    initGitRepo(repo, { message: 'commit 1' });
    git(repo, ['branch', 'base-ref']);

    writeFileDeep(repo, 'src/mod.mjs', 'export function keepMe() { return 1; }\nexport function createItem(id) { return { id }; }\n');
    commitAll(repo, 'commit 2: add createItem, remove legacyFlag');

    writeFileDeep(repo, '.harness/runtime/last-check.json', JSON.stringify({
      schema: 'aegis.check.v1',
      stateDigest: 'deadbeef12345678',
      scenarioTrace: [{ id: 'AC-1', status: 'passed', file: 'src/mod.test.mjs', title: 'AC-1: ok' }],
    }, null, 2));

    const directReport = buildCheckReport({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      lastCheckPath: resolve(repo, '.harness/runtime/last-check.json'),
      reviewStampPath: resolve(repo, '.harness/runtime/contract-review.json'),
    });
    assert.equal(directReport.schema, 'aegis.report.v1');
    assert.deepEqual(directReport.apiSurface.added.map((e) => e.name), ['createItem']);
    assert.deepEqual(directReport.apiSurface.removed.map((e) => e.name), ['legacyFlag']);
    assert.equal(directReport.apiSurface.breakingCount, 1);

    const env = humanEnvFor(repo);
    const jsonCli = runAegisCli(repo, ['report', '--json'], env);
    assert.equal(jsonCli.status, 0, jsonCli.stderr);
    const parsedJson = JSON.parse(jsonCli.stdout);
    assert.equal(parsedJson.schema, 'aegis.report.v1');
    assert.equal(parsedJson.reportDigest, directReport.reportDigest);

    const md1 = runAegisCli(repo, ['report', '--markdown'], env);
    const md2 = runAegisCli(repo, ['report', '--markdown'], env);
    assert.equal(md1.status, 0);
    assert.equal(md1.stdout, md2.stdout);
    assert.equal(md1.stdout, formatCheckReportMarkdown(directReport));
    assert.match(md1.stdout, /### Superfície de API \(Exports\)/u);
    assert.match(md1.stdout, /`createItem`/u);
    assert.match(md1.stdout, /`legacyFlag`/u);

    const receiptFile = resolve(repo, '.harness/runtime/receipt.json');
    writeFileSync(receiptFile, jsonCli.stdout);
    const ciWithReceipt = runAegisCli(repo, ['check', '--ci', '--base', 'base-ref', '--receipt', receiptFile, '--json'], env);
    assert.equal(ciWithReceipt.status, 0, ciWithReceipt.stderr || ciWithReceipt.stdout);
    const ciParsed = JSON.parse(ciWithReceipt.stdout);
    assert.equal(ciParsed.ok, true);
    assert.equal(ciParsed.ci?.receipt?.verified, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: createWorkspaceTsResolver resolve múltiplos tsconfig.json em monorepo sem colisão de aliases', () => {
  const mono = mkdtempSync(resolve(tmpdir(), 'aegis-mono-ts-'));
  const single = mkdtempSync(resolve(tmpdir(), 'aegis-single-ts-'));
  try {
    writeFileDeep(mono, 'packages/web/tsconfig.json', JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'], '@core/*': ['../core/src/*'] } },
    }));
    writeFileDeep(mono, 'packages/core/tsconfig.json', JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
    }));
    const monoFiles = {
      'packages/web/src/util.ts': 'export function formatValue(v: string) { return `web:${v}`; }\n',
      'packages/core/src/util.ts': 'export function formatValue(v: string) { return `core:${v}`; }\n',
      'packages/core/src/shared.ts': 'export function coreKernel() { return 42; }\n',
      'packages/web/src/app.ts': [
        "import { formatValue } from '@/util';",
        "import { coreKernel } from '@core/shared';",
        "export const out = `${formatValue('a')}-${coreKernel()}`;",
        '',
      ].join('\n'),
      'packages/core/src/service.ts': [
        "import { formatValue } from '@/util';",
        "export const svc = formatValue('b');",
        '',
      ].join('\n'),
    };
    const monoBytes = new Map();
    for (const [rel, text] of Object.entries(monoFiles)) {
      writeFileDeep(mono, rel, text);
      monoBytes.set(rel, Buffer.from(text, 'utf8'));
    }

    const monoResolver = createWorkspaceTsResolver({
      repositoryRoot: mono,
      observedTextPaths: Object.keys(monoFiles),
      sourceBytesByPath: monoBytes,
    });
    assert.ok(monoResolver);
    assert.deepEqual(monoResolver.findReferenceLines('formatValue', 'packages/web/src/util.ts', 'packages/web/src/app.ts'), [1, 3]);
    assert.deepEqual(monoResolver.findReferenceLines('formatValue', 'packages/web/src/util.ts', 'packages/core/src/service.ts'), []);
    assert.deepEqual(monoResolver.findReferenceLines('formatValue', 'packages/core/src/util.ts', 'packages/core/src/service.ts'), [1, 2]);
    assert.deepEqual(monoResolver.findReferenceLines('formatValue', 'packages/core/src/util.ts', 'packages/web/src/app.ts'), []);
    assert.deepEqual(monoResolver.findReferenceLines('coreKernel', 'packages/core/src/shared.ts', 'packages/web/src/app.ts'), [2, 3]);

    // Fast-path de pacote único preservado
    writeFileDeep(single, 'tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } } }));
    const singleFiles = {
      'src/util.ts': 'export function helper() { return 1; }\n',
      'src/main.ts': "import { helper } from '@/util';\nexport const x = helper();\n",
    };
    const singleBytes = new Map();
    for (const [rel, text] of Object.entries(singleFiles)) {
      writeFileDeep(single, rel, text);
      singleBytes.set(rel, Buffer.from(text, 'utf8'));
    }
    const singleResolver = createWorkspaceTsResolver({
      repositoryRoot: single,
      observedTextPaths: Object.keys(singleFiles),
      sourceBytesByPath: singleBytes,
    });
    assert.ok(singleResolver);
    assert.deepEqual(singleResolver.findReferenceLines('helper', 'src/util.ts', 'src/main.ts'), [1, 2]);
  } finally {
    rmSync(mono, { recursive: true, force: true });
    rmSync(single, { recursive: true, force: true });
  }
});

function createMonorepoForbidFixture() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-mono-forbid-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['packages'],
    lintCommand: null,
    typecheckCommand: null,
    testCommand: null,
  }, null, 2));
  writeFileDeep(repo, 'package.json', JSON.stringify({ name: 'root-mono', private: true, workspaces: ['packages/*'] }, null, 2));
  writeFileDeep(repo, 'ARCHITECTURE.md', [
    '# Architecture',
    '- LAYER-CORE [hard] [forbid-import: packages/core -> packages/web]: Core nunca importa Web.',
  ].join('\n') + '\n');
  writeFileDeep(repo, 'packages/core/package.json', JSON.stringify({ name: '@acme/core', version: '1.0.0' }));
  writeFileDeep(repo, 'packages/core/tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@web/*': ['../web/src/*'], '@ui/*': ['../ui/src/*'] } },
  }));
  writeFileDeep(repo, 'packages/web/package.json', JSON.stringify({ name: '@acme/web', version: '1.0.0' }));
  writeFileDeep(repo, 'packages/web/src/view.ts', 'export const view = 1;\n');
  writeFileDeep(repo, 'packages/ui/package.json', JSON.stringify({ name: '@acme/ui', version: '1.0.0', dependencies: { zod: '^3.0.0' } }));
  writeFileDeep(repo, 'packages/ui/src/widget.ts', "import { z } from 'zod';\nexport const widget = z;\n");
  writeFileDeep(repo, 'packages/core/src/entry.ts', "import { widget } from '@acme/ui';\nexport const ok = widget;\n");
  return repo;
}

test('AC-4: Monorepo aplica [forbid-import] (relativo, alias TS, pacote workspace) e deps por pacote', () => {
  const repo = createMonorepoForbidFixture();
  try {
    const relPaths = ['packages/core/src/entry.ts', 'packages/web/src/view.ts', 'packages/ui/src/widget.ts'];
    const workspacePackages = collectWorkspacePackageMap(repo, relPaths);
    assert.equal(workspacePackages.get('@acme/core'), 'packages/core');
    assert.equal(workspacePackages.get('@acme/web'), 'packages/web');
    assert.equal(workspacePackages.get('@acme/ui'), 'packages/ui');

    const coreTsDir = findNearestPackageConfigDir(repo, 'packages/core/src/entry.ts', 'tsconfig.json');
    assert.equal(coreTsDir, 'packages/core');
    const coreAliases = loadRepoRelativeTsconfigAliases(repo, coreTsDir ?? '');
    const rules = loadArchitectureRules(repo);

    // 1) Verificação unitária direta nos 3 vetores proibidos e 1 legítimo
    const violations = findForbiddenImportViolations({
      rules,
      relPath: 'packages/core/src/entry.ts',
      imports: ['../../web/src/view.ts', '@web/view', '@acme/web/button', '@acme/ui'],
      pathAliases: coreAliases,
      workspacePackages,
    });
    assert.equal(violations.length, 3);
    assert.ok(violations.some((v) => v.includes('LAYER-CORE') && v.includes('../../web/src/view.ts')));
    assert.ok(violations.some((v) => v.includes('LAYER-CORE') && v.includes('@web/view')));
    assert.ok(violations.some((v) => v.includes('LAYER-CORE') && v.includes('@acme/web/button')));

    // 2) runProductCheck aprova imports legítimos (pacote do workspace + dep local em packages/ui/package.json)
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const cleanCheck = runProductCheck({ repositoryRoot: repo, contractPath, skipDiff: true });
    const cleanStatic = cleanCheck.results.find((r) => r.name === 'static_checks');
    assert.equal(cleanStatic?.ok, true, `Falso positivo em monorepo limpo: ${JSON.stringify(cleanStatic)}`);

    // 3) runProductCheck bloqueia cada uma das 3 formas de import proibido
    for (const forbiddenSpec of ['../../web/src/view.ts', '@web/view', '@acme/web']) {
      writeFileDeep(repo, 'packages/core/src/entry.ts', `import { view } from '${forbiddenSpec}';\nexport const bad = view;\n`);
      const badCheck = runProductCheck({ repositoryRoot: repo, contractPath, skipDiff: true });
      const badStatic = badCheck.results.find((r) => r.name === 'static_checks');
      assert.equal(badStatic?.ok, false, `Esperado bloqueio para '${forbiddenSpec}'`);
      assert.ok(
        badStatic?.details.some((d) => d.includes('LAYER-CORE') && d.includes(forbiddenSpec)),
        `Esperado detalhe com LAYER-CORE e ${forbiddenSpec}, obtido: ${JSON.stringify(badStatic?.details)}`,
      );
    }
    assert.equal(readFileSync(resolve(repo, 'packages/ui/src/widget.ts'), 'utf8').includes('zod'), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: D1 ack de quebra API é lido do contrato também em CI e D2 .. interno normaliza, escapando rejeita', () => {
  const repo = createApiFixtureRepo();
  const outside = mkdtempSync(resolve(tmpdir(), 'aegis-d2-outside-'));
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeContractFixture(contractPath, buildApiContract({
      riskLabel: 'alto',
      extraDecisions: ['- Quebra API: VERSION: removida intencionalmente na v2'],
    }));
    writeFileDeep(repo, 'src/api.mjs', 'export function compute(x) { return x + 1; }\n');
    const baseSha = git(repo, ['rev-parse', 'base-ref']).trim();

    // D1: sem contractText explícito, CI carrega o contrato do disco p/ o ack.
    const ciStage = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'], contractPath, ci: true,
    });
    assert.equal(ciStage.stage, null);
    assert.equal(ciStage.warning, null);
    assert.deepEqual(ciStage.apiSurface.acknowledged.map((e) => e.name), ['VERSION']);
    assert.equal(ciStage.apiSurface.breaking.length, 0);
    const allowStage = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'], contractPath, allowPaths: ['src/api.mjs'],
    });
    assert.equal(allowStage.apiSurface.breaking.length, 0);

    // D2: .. que fica dentro normaliza; .. que escapa é rejeitado sem ler fora.
    writeFileDeep(repo, 'packages/core/tsconfig.json', JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@web/*': ['../web/src/*'], '@escape/*': ['../../../outside/*'] } },
    }));
    writeFileDeep(repo, 'packages/web/package.json', JSON.stringify({ name: '@acme/web', version: '1.0.0' }));
    writeFileDeep(outside, 'package.json', JSON.stringify({ name: 'outside-pkg', version: '1.0.0' }));
    assert.equal(findNearestPackageConfigDir(repo, 'packages/web/../core/src/entry.ts', 'tsconfig.json'), 'packages/core');
    assert.equal(findNearestPackageConfigDir(repo, '../outside/src/entry.ts', 'package.json'), null);
    assert.equal(findNearestPackageConfigDir(repo, 'packages/../../outside/src/entry.ts', 'package.json'), null);
    const aliases = loadRepoRelativeTsconfigAliases(repo, 'packages/web/../core');
    assert.deepEqual(aliases.map((a) => [a.prefix, a.targets]), [['@web/', ['packages/web/src/*']]]);
    assert.deepEqual(loadRepoRelativeTsconfigAliases(repo, '../outside'), []);

    writeFileDeep(repo, 'package.json', JSON.stringify({
      name: 'mono-root', version: '1.0.0', workspaces: ['packages/../packages/*', '../outside', 'packages/../../outside'],
    }));
    const workspacePackages = collectWorkspacePackageMap(repo, []);
    assert.equal(workspacePackages.get('@acme/web'), 'packages/web');
    assert.equal(workspacePackages.has('outside-pkg'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('AC-6: contrato API/UI (membros Props, params, retorno, union, enum)', () => {
  const before = extractPublicApiSurface('src/ui.tsx', [
    'export interface Props { title: string; count?: number; onClose: () => void }',
    'export function save(id: string, opts?: object): boolean { return true; }',
    'export type Mode = "a" | "b";',
    'export enum Kind { A, B }',
    '',
  ].join('\n'));
  const after = extractPublicApiSurface('src/ui.tsx', [
    'export interface Props { title: string; count: number; extra: string }',
    'export function save(id: number, opts: object, force: boolean): void {}',
    'export type Mode = "a";',
    'export enum Kind { A, C }',
    '',
  ].join('\n'));
  const diff = diffPublicApiSurface({ file: 'src/ui.tsx', beforeExports: before, afterExports: after });
  const byName = new Map(diff.signatureChanged.map((entry) => [entry.name, entry.changes]));
  assert.deepEqual(byName.get('Props'), ['MEMBER_BECAME_REQUIRED', 'MEMBER_REMOVED', 'REQUIRED_MEMBER_ADDED']);
  assert.deepEqual(byName.get('save'), ['PARAM_BECAME_REQUIRED', 'PARAM_TYPE_CHANGED', 'REQUIRED_PARAM_ADDED', 'RETURN_TYPE_CHANGED']);
  assert.deepEqual(byName.get('Mode'), ['CONTRACT_SHAPE_CHANGED']);
  assert.deepEqual(byName.get('Kind'), ['ENUM_MEMBER_REMOVED']);

  // Aditivo não quebra: param opcional novo, membro opcional novo, literal novo.
  const additiveBefore = extractPublicApiSurface('src/a.ts',
    'export function f(a: string): number { return 1; }\nexport interface P { x: string }\nexport type M = "a";\n');
  const additiveAfter = extractPublicApiSurface('src/a.ts',
    'export function f(a: string, b?: number): number { return 1; }\nexport interface P { x: string; y?: number }\nexport type M = "a" | "b";\n');
  assert.deepEqual(
    diffPublicApiSurface({ file: 'src/a.ts', beforeExports: additiveBefore, afterExports: additiveAfter }).signatureChanged,
    [],
  );
  // Renomear parâmetro posicional e mudar valor de const não são julgados.
  const renameBefore = extractPublicApiSurface('src/b.mjs', 'export function g(alpha) { return alpha; }\nexport const V = 1;\n');
  const renameAfter = extractPublicApiSurface('src/b.mjs', 'export function g(beta) { return beta; }\nexport const V = 2;\n');
  assert.deepEqual(
    diffPublicApiSurface({ file: 'src/b.mjs', beforeExports: renameBefore, afterExports: renameAfter }).signatureChanged,
    [],
  );

  // Reconhecimento em risco alto e aviso em risco normal.
  const repo = createApiFixtureRepo();
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileDeep(repo, 'src/api.mjs', 'export function compute(x, y) { return x + y; }\nexport const VERSION = 1;\n');
    const baseSha = git(repo, ['rev-parse', 'base-ref']).trim();
    const baseData = {
      authorizedFiles: [{ path: 'src/api.mjs', isNew: false }],
      scope: ['Ajustar compute.'], outOfScope: [], decisions: [], risk: 'normal',
      scenarios: [{ kind: 'main', id: 'AC-1', title: 'soma', given: 'x', when: 'compute', then: 'soma' }],
    };
    const standard = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: baseData,
    });
    assert.equal(standard.stage, null);
    assert.ok(standard.warning?.includes('EXPORT_SIGNATURE_CHANGED'));
    const acked = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: { ...baseData, decisions: ['Quebra API: compute: novo parâmetro obrigatório'] },
      effectiveRisk: 'high',
    });
    assert.equal(acked.stage, null);
    assert.equal(acked.apiSurface.acknowledged.length, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3 preservar via trivial --allow e contratos normais sem regressão', () => {
  const repo = createApiFixtureRepo();
  try {
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileDeep(repo, 'src/api.mjs', 'export function compute(x, y) { return x + y; }\nexport const VERSION = 1;\n');
    const baseSha = git(repo, ['rev-parse', 'base-ref']).trim();
    const baseData = {
      authorizedFiles: [{ path: 'src/api.mjs', isNew: false }],
      scope: ['Ajustar compute.'], outOfScope: [], decisions: [], risk: 'normal',
      scenarios: [
        { kind: 'main', id: 'AC-1', title: 'soma', given: 'x', when: 'compute', then: 'soma' },
        { kind: 'boundary', id: 'AC-2', title: 'zero', given: '0', when: 'compute', then: '0' },
      ],
    };
    const highBlocked = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: { ...baseData, risk: 'high' }, effectiveRisk: 'high',
    });
    assert.equal(highBlocked.stage?.failCode, 'API_SURFACE_BREAKING_CHANGE');
    const highAcked = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: { ...baseData, risk: 'high', decisions: ['Quebra API: compute: novo parâmetro obrigatório'] },
      effectiveRisk: 'high',
    });
    assert.equal(highAcked.stage, null);
    assert.equal(highAcked.apiSurface.acknowledged.length, 1);
    const normal = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: baseData,
    });
    assert.equal(normal.stage, null);
    assert.ok(normal.warning?.includes('EXPORT_SIGNATURE_CHANGED'));
    const viaAllow = buildApiSurfaceStage({
      repositoryRoot: repo, baseCommitSha: baseSha, changedProductFiles: ['src/api.mjs'],
      contractPath, contractData: baseData, allowPaths: ['src/api.mjs'],
    });
    assert.equal(viaAllow.stage, null);
    assert.ok(viaAllow.warning?.includes('EXPORT_SIGNATURE_CHANGED'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
