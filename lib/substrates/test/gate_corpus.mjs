import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { canonicalDigest, compareCodeUnits } from '../../lib/canonical_json.mjs';
import {
  resolveGitHeadSha,
  verifyContractMarkdown,
  writeContractVerificationStamp,
  writeReviewStamp,
} from '../../lib/contract_verifier.mjs';
import { runProductCheck } from '../../lib/product_checker.mjs';
import { initGitRepo } from './_helpers.mjs';

export const GATE_CORPUS_SCHEMA = 'aegis.gate_efficacy.v1';

export const EXPECTED_DETECTORS = Object.freeze([
  'TEST_ASSERTION_REGRESSION',
  'architecture_forbid',
  'dependency_freeze',
  'diff_guard',
  'scope_boundary',
  'secrets',
  'test_quality',
]);

const DEFAULT_AUTHORIZED = ['src/calc.mjs', 'src/calc.test.mjs'];
const BASE_CALC = 'export function add(a, b) {\n  return a + b;\n}\n';

const BASE_CALC_TEST = [
  "import assert from 'node:assert/strict';",
  "import test from 'node:test';",
  "import { add } from './calc.mjs';",
  '',
  "test('AC-1: soma positivos', () => {",
  '  assert.equal(add(2, 3), 5);',
  '  assert.equal(add(10, 5), 15);',
  '});',
  '',
  "test('AC-2: soma com zero', () => {",
  '  assert.equal(add(0, 7), 7);',
  '});',
  '',
].join('\n');

function writeRepoFile(repoDir, relPath, content) {
  const fullPath = resolve(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function buildContractMarkdown({ authorizedFiles, scopeNote = 'Ajustar módulo de cálculo.', extraDecisions = [] }) {
  const fileLines = authorizedFiles.map((entry) => `- \`${entry}\``);
  const decisionLines = ['- Risco: normal', ...extraDecisions];
  return [
    '# Contrato',
    '## Escopo',
    scopeNote,
    '## Arquivos',
    ...fileLines,
    '## Decisões',
    ...decisionLines,
    '## Casos de prova',
    '### AC-1: soma positivos',
    '- Dado: dois inteiros positivos',
    '- Quando: add é chamado',
    '- Então: retorna a soma correta',
    '### AC-2: soma com zero',
    '- Dado: zero e um inteiro',
    '- Quando: add é chamado',
    '- Então: preserva o inteiro',
    '',
  ].join('\n');
}

function createBaseCorpusRepo({ extraFiles = {}, architectureMd = null } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-gate-corpus-'));
  writeRepoFile(repo, '.harness/config/project.json', JSON.stringify({ sourceRoots: ['src'] }, null, 2));
  writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'corpus-fixture', type: 'module' }, null, 2));
  writeRepoFile(repo, 'src/calc.mjs', BASE_CALC);
  writeRepoFile(repo, 'src/calc.test.mjs', BASE_CALC_TEST);
  if (architectureMd) writeRepoFile(repo, 'ARCHITECTURE.md', architectureMd);
  for (const [relPath, content] of Object.entries(extraFiles)) {
    writeRepoFile(repo, relPath, content);
  }
  initGitRepo(repo);
  return repo;
}

async function sealRepoContract(repo, { contractText, authorizedPaths }) {
  const runtimeDir = resolve(repo, '.harness/runtime');
  const contractPath = resolve(runtimeDir, 'contract.md');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(contractPath, contractText);
  await writeReviewStamp({
    stampPath: resolve(runtimeDir, 'contract-review.json'),
    contractText,
    verdict: 'PASS',
    repositoryRoot: repo,
  });
  await writeContractVerificationStamp({
    stampPath: resolve(runtimeDir, 'contract-verified.json'),
    contractText,
    sourceRoots: ['src'],
    authorizedPaths,
    baseCommitSha: resolveGitHeadSha(repo),
    repositoryRoot: repo,
  });
  return contractPath;
}

async function createDefaultSealedTemplate() {
  const repo = createBaseCorpusRepo();
  const contractText = buildContractMarkdown({ authorizedFiles: DEFAULT_AUTHORIZED });
  await sealRepoContract(repo, { contractText, authorizedPaths: DEFAULT_AUTHORIZED });
  return repo;
}

function cloneTemplateRepo(templateDir) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-gate-corpus-'));
  cpSync(templateDir, repo, { recursive: true });
  return repo;
}

function findStageFailure(checkRes, stageName, expectedCode, detailPattern = null) {
  const stage = checkRes.results.find((entry) => entry.name === stageName);
  if (!stage || stage.ok) return { matched: false, observedCode: stage?.code ?? (checkRes.ok ? 'PASS' : 'OTHER_FAIL') };
  const codeOk = !expectedCode || stage.code === expectedCode;
  const details = Array.isArray(stage.details) ? stage.details : [];
  const detailOk = !detailPattern || details.some((line) => detailPattern.test(String(line)));
  return { matched: codeOk && detailOk, observedCode: stage.code ?? 'STAGE_FAIL' };
}

function summarizeCaseResult({ id, detector, expectedBlocked, actualBlocked, matchedDetector, observedCode }) {
  return {
    id,
    detector,
    kind: expectedBlocked ? 'seeded_defect' : 'benign_control',
    expectedBlocked,
    actualBlocked,
    matchedDetector,
    passed: expectedBlocked ? (actualBlocked && matchedDetector) : !actualBlocked,
    observedCode,
  };
}

function resolveCaseMatchInfo(checkRes, { expectedBlocked, stageName, expectedCode, detailPattern }) {
  if (expectedBlocked && stageName) {
    return findStageFailure(checkRes, stageName, expectedCode, detailPattern);
  }
  const firstFailCode = checkRes.results.find((r) => !r.ok)?.code ?? 'FAIL';
  return {
    matched: checkRes.ok,
    observedCode: checkRes.ok ? 'PASS' : firstFailCode,
  };
}

async function prepareCaseRepo({
  defaultTemplate,
  useDefaultTemplate,
  extraFiles,
  architectureMd,
  authorizedPaths,
  contractAuthorizedFiles,
  scopeNote,
}) {
  if (useDefaultTemplate && defaultTemplate) {
    const repo = cloneTemplateRepo(defaultTemplate);
    return { repo, contractPath: resolve(repo, '.harness/runtime/contract.md') };
  }
  const repo = createBaseCorpusRepo({ extraFiles, architectureMd });
  const contractText = buildContractMarkdown({ authorizedFiles: contractAuthorizedFiles, scopeNote });
  const contractPath = await sealRepoContract(repo, { contractText, authorizedPaths });
  return { repo, contractPath };
}

async function runCheckCorpusCase({
  id,
  detector,
  expectedBlocked,
  stageName = null,
  expectedCode = null,
  detailPattern = null,
  architectureMd = null,
  extraFiles = {},
  authorizedPaths = DEFAULT_AUTHORIZED,
  contractAuthorizedFiles = authorizedPaths,
  scopeNote = 'Ajustar módulo de cálculo.',
  defaultTemplate = null,
  useDefaultTemplate = false,
  applyEdits,
}) {
  const { repo, contractPath } = await prepareCaseRepo({
    defaultTemplate,
    useDefaultTemplate,
    extraFiles,
    architectureMd,
    authorizedPaths,
    contractAuthorizedFiles,
    scopeNote,
  });
  try {
    applyEdits(repo);
    const checkRes = runProductCheck({ repositoryRoot: repo, contractPath });
    const matchInfo = resolveCaseMatchInfo(checkRes, { expectedBlocked, stageName, expectedCode, detailPattern });
    return summarizeCaseResult({
      id,
      detector,
      expectedBlocked,
      actualBlocked: !checkRes.ok,
      matchedDetector: matchInfo.matched,
      observedCode: matchInfo.observedCode,
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function buildDiffGuardCases(defaultTemplate) {
  return [
    () => runCheckCorpusCase({
      id: 'diff_guard:defect:blind_suppressions',
      detector: 'diff_guard',
      expectedBlocked: true,
      stageName: 'diff_guard',
      expectedCode: 'DIFF_GUARD_VIOLATION',
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc.mjs', `${BASE_CALC}// @ts-ignore\n// eslint-disable\nexport const extra = 1;\n`);
      },
    }),
    () => runCheckCorpusCase({
      id: 'diff_guard:benign:named_and_string_literal',
      detector: 'diff_guard',
      expectedBlocked: false,
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        const safeCode = [
          BASE_CALC.trimEnd(),
          '// eslint-disable-next-line no-console',
          '// @ts-expect-error justificativa técnica explícita',
          'export const doc = `// @ts-ignore\\n// eslint-disable`;',
          '',
        ].join('\n');
        writeRepoFile(repo, 'src/calc.mjs', safeCode);
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}test('extra', () => { assert.equal(add(1, 1), 2); });\n`);
      },
    }),
  ];
}

function buildAssertionRegressionCases(defaultTemplate) {
  return [
    () => runCheckCorpusCase({
      id: 'TEST_ASSERTION_REGRESSION:defect:removed_assertion',
      detector: 'TEST_ASSERTION_REGRESSION',
      expectedBlocked: true,
      stageName: 'product_tests',
      expectedCode: 'TEST_ASSERTION_REGRESSION',
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        const weakenedTest = [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { add } from './calc.mjs';",
          '',
          "test('AC-1: soma positivos', () => {",
          '  assert.equal(add(2, 3), 5);',
          '});',
          '',
          "test('AC-2: soma com zero', () => {",
          '  assert.equal(add(0, 7), 7);',
          '});',
          '',
        ].join('\n');
        writeRepoFile(repo, 'src/calc.test.mjs', weakenedTest);
      },
    }),
    () => runCheckCorpusCase({
      id: 'TEST_ASSERTION_REGRESSION:benign:submodule_extract',
      detector: 'TEST_ASSERTION_REGRESSION',
      expectedBlocked: false,
      authorizedPaths: ['src/calc.mjs', 'src/calc.test.mjs', 'src/calc_cases.mjs'],
      contractAuthorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs', 'src/calc_cases.mjs [novo]'],
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc_cases.mjs', [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { add } from './calc.mjs';",
          "test('extra: soma pares grandes', () => {",
          '  assert.equal(add(10, 5), 15);',
          '  assert.equal(add(20, 30), 50);',
          '});',
          '',
        ].join('\n'));
        writeRepoFile(repo, 'src/calc.test.mjs', [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { add } from './calc.mjs';",
          "import './calc_cases.mjs';",
          "test('AC-1: soma positivos', () => {",
          '  assert.equal(add(2, 3), 5);',
          '});',
          "test('AC-2: soma com zero', () => {",
          '  assert.equal(add(0, 7), 7);',
          '});',
          '',
        ].join('\n'));
      },
    }),
  ];
}

function buildTestQualityCases(defaultTemplate) {
  return [
    () => runCheckCorpusCase({
      id: 'test_quality:defect:hollow_only_tautology',
      detector: 'test_quality',
      expectedBlocked: true,
      stageName: 'product_tests',
      expectedCode: 'TEST_COVERAGE_OR_INTEGRITY_FAILED',
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        const badTests = [
          BASE_CALC_TEST.trimEnd(),
          "test('hollow case', () => { const ok = true; void ok; });",
          "test.only('taut', () => { assert.equal(1, 1); });",
          '',
        ].join('\n');
        writeRepoFile(repo, 'src/calc.test.mjs', badTests);
      },
    }),
    () => runCheckCorpusCase({
      id: 'test_quality:benign:real_assertions',
      detector: 'test_quality',
      expectedBlocked: false,
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}test('negativos', () => { assert.equal(add(-2, 5), 3); });\n`);
      },
    }),
  ];
}

function buildArchitectureForbidCases() {
  const archMd = [
    '# Arquitetura',
    '## Regras',
    '- `LAYER-BOUNDARY` [hard] [forbid-import: src/domain -> src/infra]: Domínio não importa infra.',
    '- `NO-EVAL` [hard] [forbid: eval]: Proibido usar eval.',
    '',
  ].join('\n');
  const baseExtras = {
    'src/infra/db.mjs': 'export const dbName = "mem";\n',
    'src/shared/util.mjs': 'export const factor = 2;\n',
    'src/domain/service.mjs': "import { factor } from '../shared/util.mjs';\nexport const compute = (x) => x * factor;\n",
  };
  return [
    () => runCheckCorpusCase({
      id: 'architecture_forbid:defect:forbid_import',
      detector: 'architecture_forbid',
      expectedBlocked: true,
      stageName: 'static_checks',
      expectedCode: 'STATIC_CHECK_FAILED',
      detailPattern: /forbid-import/iu,
      architectureMd: archMd,
      extraFiles: baseExtras,
      authorizedPaths: ['src/domain/service.mjs', 'src/calc.test.mjs'],
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/domain/service.mjs', "import { dbName } from '../infra/db.mjs';\nexport const compute = () => dbName;\n");
      },
    }),
    async () => {
      const repo = mkdtempSync(resolve(tmpdir(), 'aegis-gate-corpus-'));
      try {
        writeRepoFile(repo, '.harness/config/project.json', JSON.stringify({ sourceRoots: ['src'] }));
        writeRepoFile(repo, 'ARCHITECTURE.md', archMd);
        writeRepoFile(repo, 'src/calc.mjs', BASE_CALC);
        const contractPath = resolve(repo, '.harness/runtime/contract.md');
        writeRepoFile(repo, '.harness/runtime/contract.md', buildContractMarkdown({
          authorizedFiles: ['src/calc.mjs'],
          scopeNote: 'Usar eval para avaliar a expressão dinâmica.',
        }));
        const res = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
        const matched = !res.ok && res.errors.some((e) => /NO-EVAL/u.test(e));
        return summarizeCaseResult({
          id: 'architecture_forbid:defect:contract_forbid_token',
          detector: 'architecture_forbid',
          expectedBlocked: true,
          actualBlocked: !res.ok,
          matchedDetector: matched,
          observedCode: res.ok ? 'PASS' : 'CONTRACT_ARCHITECTURE_VIOLATION',
        });
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
    () => runCheckCorpusCase({
      id: 'architecture_forbid:benign:allowed_import_and_negation',
      detector: 'architecture_forbid',
      expectedBlocked: false,
      architectureMd: archMd,
      extraFiles: baseExtras,
      authorizedPaths: ['src/domain/service.mjs', 'src/calc.test.mjs'],
      scopeNote: 'Refatorar service sem usar eval.\nFora do escopo: eval dinâmico.',
      applyEdits: (repo) => {
        const contractPath = resolve(repo, '.harness/runtime/contract.md');
        const verifyRes = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
        if (!verifyRes.ok) throw new Error(`Unexpected baseline verify failure: ${verifyRes.errors.join('; ')}`);
        writeRepoFile(repo, 'src/domain/service.mjs', "import { factor } from '../shared/util.mjs';\nexport const compute = (x) => x * factor + 1;\n");
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}import { compute } from './domain/service.mjs';\ntest('service', () => { assert.equal(compute(2), 5); });\n`);
      },
    }),
  ];
}

function buildSecretsCases(defaultTemplate) {
  const syntheticToken = ['ghp', '_'].join('') + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  return [
    () => runCheckCorpusCase({
      id: 'secrets:defect:hardcoded_token',
      detector: 'secrets',
      expectedBlocked: true,
      stageName: 'static_checks',
      expectedCode: 'STATIC_CHECK_FAILED',
      detailPattern: /hardcoded_secret/iu,
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc.mjs', `${BASE_CALC}export const token = '${syntheticToken}';\n`);
      },
    }),
    () => runCheckCorpusCase({
      id: 'secrets:benign:env_var_lookup',
      detector: 'secrets',
      expectedBlocked: false,
      defaultTemplate,
      useDefaultTemplate: true,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc.mjs', `${BASE_CALC}export const token = process.env.API_TOKEN ?? 'dev-placeholder';\n`);
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}test('add', () => { assert.equal(add(3, 4), 7); });\n`);
      },
    }),
  ];
}

function buildDependencyFreezeCases() {
  const archMd = '# Arquitetura\n## Regras\n- `DEPENDENCY-FREEZE` [hard]: Dependências congeladas.\n';
  const subPkgBase = JSON.stringify({ name: 'sub-pkg', version: '1.0.0', scripts: { test: 'echo ok' } }, null, 2) + '\n';
  return [
    () => runCheckCorpusCase({
      id: 'dependency_freeze:defect:dependencies_modified',
      detector: 'dependency_freeze',
      expectedBlocked: true,
      stageName: 'dependency_guard',
      expectedCode: 'DEPENDENCY_FREEZE_VIOLATION',
      architectureMd: archMd,
      extraFiles: { 'src/pkg/package.json': subPkgBase },
      authorizedPaths: ['src/pkg/package.json', 'src/calc.test.mjs'],
      applyEdits: (repo) => {
        const nextPkg = JSON.stringify({
          name: 'sub-pkg',
          version: '1.0.0',
          scripts: { test: 'echo ok' },
          dependencies: { 'fake-dep': '1.0.0' },
        }, null, 2) + '\n';
        writeRepoFile(repo, 'src/pkg/package.json', nextPkg);
      },
    }),
    () => runCheckCorpusCase({
      id: 'dependency_freeze:benign:scripts_only_edit',
      detector: 'dependency_freeze',
      expectedBlocked: false,
      architectureMd: archMd,
      extraFiles: { 'src/pkg/package.json': subPkgBase },
      authorizedPaths: ['src/pkg/package.json', 'src/calc.test.mjs'],
      applyEdits: (repo) => {
        const nextPkg = JSON.stringify({
          name: 'sub-pkg',
          version: '1.0.0',
          scripts: { test: 'echo ok', lint: 'echo lint' },
        }, null, 2) + '\n';
        writeRepoFile(repo, 'src/pkg/package.json', nextPkg);
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}test('pkg', () => { assert.equal(add(4, 4), 8); });\n`);
      },
    }),
  ];
}

function buildScopeBoundaryCases() {
  return [
    () => runCheckCorpusCase({
      id: 'scope_boundary:defect:unauthorized_file',
      detector: 'scope_boundary',
      expectedBlocked: true,
      stageName: 'scope',
      expectedCode: 'SCOPE_VIOLATION',
      extraFiles: { 'src/unlisted.mjs': 'export const secret = 1;\n' },
      authorizedPaths: DEFAULT_AUTHORIZED,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/unlisted.mjs', 'export const secret = 2;\n');
      },
    }),
    () => runCheckCorpusCase({
      id: 'scope_boundary:benign:authorized_only',
      detector: 'scope_boundary',
      expectedBlocked: false,
      extraFiles: { 'src/unlisted.mjs': 'export const secret = 1;\n' },
      authorizedPaths: DEFAULT_AUTHORIZED,
      applyEdits: (repo) => {
        writeRepoFile(repo, 'src/calc.mjs', `${BASE_CALC}export const sub = (a, b) => a - b;\n`);
        writeRepoFile(repo, 'src/calc.test.mjs', `${BASE_CALC_TEST}test('ok', () => { assert.equal(add(5, 5), 10); });\n`);
      },
    }),
  ];
}

function buildDetectorBreakdown(cases) {
  const grouped = new Map();
  for (const item of cases) {
    const bucket = grouped.get(item.detector) ?? {
      seededDefects: 0,
      capturedDefects: 0,
      benignControls: 0,
      falseBlocks: 0,
    };
    if (item.expectedBlocked) {
      bucket.seededDefects += 1;
      if (item.actualBlocked && item.matchedDetector) bucket.capturedDefects += 1;
    } else {
      bucket.benignControls += 1;
      if (item.actualBlocked) bucket.falseBlocks += 1;
    }
    grouped.set(item.detector, bucket);
  }
  const byDetector = {};
  for (const name of [...grouped.keys()].sort(compareCodeUnits)) {
    const bucket = grouped.get(name);
    byDetector[name] = {
      ...bucket,
      captureRate: bucket.seededDefects > 0 ? bucket.capturedDefects / bucket.seededDefects : 1,
      falseBlockRate: bucket.benignControls > 0 ? bucket.falseBlocks / bucket.benignControls : 0,
    };
  }
  return byDetector;
}

export async function runGateEfficacyCorpus() {
  const defaultTemplate = await createDefaultSealedTemplate();
  try {
    const runners = [
      ...buildDiffGuardCases(defaultTemplate),
      ...buildAssertionRegressionCases(defaultTemplate),
      ...buildTestQualityCases(defaultTemplate),
      ...buildArchitectureForbidCases(),
      ...buildSecretsCases(defaultTemplate),
      ...buildDependencyFreezeCases(),
      ...buildScopeBoundaryCases(),
    ];
    const rawCases = [];
    for (const runner of runners) {
      rawCases.push(await runner());
    }
    const cases = rawCases.sort((left, right) => compareCodeUnits(left.id, right.id));
    const seededDefects = cases.filter((c) => c.expectedBlocked).length;
    const capturedDefects = cases.filter((c) => c.expectedBlocked && c.actualBlocked && c.matchedDetector).length;
    const benignControls = cases.filter((c) => !c.expectedBlocked).length;
    const falseBlocks = cases.filter((c) => !c.expectedBlocked && c.actualBlocked).length;
    const payload = {
      schema: GATE_CORPUS_SCHEMA,
      total: cases.length,
      seededDefects,
      capturedDefects,
      benignControls,
      falseBlocks,
      captureRate: seededDefects > 0 ? capturedDefects / seededDefects : 1,
      falseBlockRate: benignControls > 0 ? falseBlocks / benignControls : 0,
      byDetector: buildDetectorBreakdown(cases),
      cases,
    };
    return { ...payload, digest: canonicalDigest(payload) };
  } finally {
    rmSync(defaultTemplate, { recursive: true, force: true });
  }
}

function formatHumanReport(report) {
  const lines = [
    `[AEGIS][GATE_CORPUS] schema=${report.schema} digest=${report.digest.slice(0, 12)}`,
    `total=${report.total} capture=${report.capturedDefects}/${report.seededDefects} (${(report.captureRate * 100).toFixed(1)}%) falseBlocks=${report.falseBlocks}/${report.benignControls} (${(report.falseBlockRate * 100).toFixed(1)}%)`,
  ];
  for (const [detector, stats] of Object.entries(report.byDetector)) {
    lines.push(`- ${detector}: capture=${stats.capturedDefects}/${stats.seededDefects}, falseBlocks=${stats.falseBlocks}/${stats.benignControls}`);
  }
  return `${lines.join('\n')}\n`;
}

async function runCliMain() {
  const jsonMode = process.argv.includes('--json');
  const report = await runGateEfficacyCorpus();
  process.stdout.write(jsonMode ? `${JSON.stringify(report, null, 2)}\n` : formatHumanReport(report));
  if (report.captureRate < 1 || report.falseBlockRate > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCliMain();
}
