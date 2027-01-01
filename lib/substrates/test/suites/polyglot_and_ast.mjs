import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { analyzeFilesWithAstAdapters, getDegradedAstExtensions, isReservedJsTsExtension, probeAstAdapters } from '../../../lib/ast_adapters.mjs';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { canonicalDigest } from '../../../lib/canonical_json.mjs';
import { verifyContract, writeContractVerificationStamp } from '../../../lib/contract_verifier.mjs';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { runPythonRulesStage } from '../../../lib/python_checks.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics } from '../../../lib/project_onboarding.mjs';
import { isEntrypointPath, isFallbackOnlyEvidence, resolveDiscoveryScope } from '../../../lib/source_evidence.mjs';
import { parseStructuredTestReportContent, parseStructuredTestReportFile } from '../../../lib/test_report_parser.mjs';
import { extractTestFileStem, isPathCovered, isProductTestPath, loadProjectConfig, observeWorkspace } from '../../../lib/workspace_observer.mjs';
import {
  buildWorkspaceSkeleton,
  extractActiveTestCases,
  extractAstIdentifierLines,
  extractAstImports,
  extractFileSymbols,
  inspectTestFileAssertions,
} from '../../../lib/workspace_skeleton.mjs';
import { contractData, initGitRepo, writeContractFixture } from '../_helpers.mjs';
test('AC-1: Detecção universal de testes, companheiros e ignores em workspace_observer e contract_verifier', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac1-'));
  try {
    mkdirSync(resolve(repo, 'pkg/.venv'), { recursive: true });
    mkdirSync(resolve(repo, 'pkg/__pycache__'), { recursive: true });
    mkdirSync(resolve(repo, 'pkg/target'), { recursive: true });
    mkdirSync(resolve(repo, 'tests'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });

    writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n');
    writeFileSync(resolve(repo, 'pkg/api.py'), 'def handle() -> int:\n    return 200\n');
    writeFileSync(resolve(repo, 'pkg/sum.go'), 'package pkg\nfunc Sum(a, b int) int { return a + b }\n');
    writeFileSync(resolve(repo, 'pkg/math.rs'), 'pub fn mul(a: i32, b: i32) -> i32 { a * b }\n');
    writeFileSync(resolve(repo, 'pkg/test_calc.py'), 'def test_add():\n    assert 1 + 1 == 2\n');
    writeFileSync(resolve(repo, 'pkg/calc_test.py'), 'def test_add_alt():\n    assert 2 + 2 == 4\n');
    writeFileSync(resolve(repo, 'pkg/sum_test.go'), 'package pkg\n');
    writeFileSync(resolve(repo, 'pkg/math_test.rs'), '#[test]\nfn it_works() {}\n');
    writeFileSync(resolve(repo, 'tests/test_api.py'), 'def test_api():\n    assert True\n');
    writeFileSync(resolve(repo, 'tests/integration.rs'), '#[test]\nfn integration() {}\n');
    writeFileSync(resolve(repo, 'tests/conftest.py'), 'import pytest\n');

    writeFileSync(resolve(repo, 'pkg/.venv/lib.py'), 'IGNORED = 1\n');
    writeFileSync(resolve(repo, 'pkg/__pycache__/calc.py'), 'IGNORED = 2\n');
    writeFileSync(resolve(repo, 'pkg/target/out.rs'), 'pub fn ignored() {}\n');
    writeFileSync(resolve(repo, 'pkg/poetry.lock'), '[[package]]\n');
    writeFileSync(resolve(repo, 'pkg/uv.lock'), 'version = 1\n');
    writeFileSync(resolve(repo, 'pkg/Cargo.lock'), 'version = 3\n');
    writeFileSync(resolve(repo, 'pkg/go.sum'), 'example.com/x v1.0.0 h1:abc=\n');

    for (const tp of ['pkg/test_calc.py', 'pkg/calc_test.py', 'tests/test_api.py']) {
      assert.equal(isProductTestPath(tp), true, `Esperado teste reconhecido: ${tp}`);
    }
    assert.equal(isProductTestPath('tests/conftest.py'), false);
    assert.equal(isProductTestPath('pkg/calc.py'), false);
    assert.equal(extractTestFileStem('pkg/test_calc.py'), 'calc');
    assert.equal(extractTestFileStem('pkg/calc_test.py'), 'calc');
    // Foco TS+Python: stems de outras línguas são legado removido.
    assert.equal(isProductTestPath('pkg/sum_test.go'), false);
    assert.equal(extractTestFileStem('pkg/math_test.rs'), null);
    assert.equal(extractTestFileStem('tests/conftest.py'), null);

    const authorized = ['pkg/calc.py', 'pkg/api.py', 'pkg/sum.go', 'pkg/math.rs'];
    assert.equal(isPathCovered('pkg/test_calc.py', authorized), true);
    assert.equal(isPathCovered('pkg/calc_test.py', authorized), true);
    assert.equal(isPathCovered('pkg/sum_test.go', authorized), false);
    assert.equal(isPathCovered('tests/test_api.py', authorized), false);

    const { discovery } = observeWorkspace(repo, { sourceRoots: ['pkg', 'tests'] });
    const observedPaths = discovery.files.map((f) => f.path);
    for (const hidden of ['pkg/.venv/lib.py', 'pkg/__pycache__/calc.py', 'pkg/target/out.rs', 'pkg/poetry.lock', 'pkg/uv.lock', 'pkg/Cargo.lock', 'pkg/go.sum']) {
      assert.equal(observedPaths.includes(hidden), false, `Artefato ignorado vazou para discovery.files: ${hidden}`);
    }
    for (const lockRel of ['pkg/poetry.lock', 'pkg/uv.lock', 'pkg/Cargo.lock', 'pkg/go.sum']) {
      const entry = discovery.ignoredEntries.find((e) => e.path === lockRel);
      assert.equal(entry?.reason, 'NON_CODE_ASSET', `Lockfile deve ser NON_CODE_ASSET: ${lockRel}`);
    }

    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeContractFixture(contractPath, contractData({
      scope: ['Atualizar módulos Python, Go e Rust.'],
      authorizedFiles: ['pkg/api.py', 'pkg/sum.go', 'pkg/math.rs'],
      scenarios: [
        ['válido', 'entrada válida', 'executa', 'aprova'],
        ['inválido', 'entrada inválida', 'executa', 'falha fechado'],
      ],
    }));
    const verified = verifyContract({ repositoryRoot: repo, contractPath, sourceRoots: ['pkg', 'tests'] });
    assert.equal(verified.ok, false, `Contrato sem o teste relacionado deveria falhar: ${JSON.stringify(verified.errors)}`);
    assert.deepEqual(verified.authorizedPaths, ['pkg/api.py', 'pkg/math.rs', 'pkg/sum.go']);
    assert.ok(
      verified.errors.some((w) => w.includes('tests/test_api.py')),
      `Esperado erro de teste relacionado ausente para tests/test_api.py, got: ${JSON.stringify(verified.errors)}`,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: Parser universal de relatórios de teste e falha fechada em entradas malformadas', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac2-'));
  try {
    mkdirSync(resolve(repo, 'tests'), { recursive: true });
    writeFileSync(resolve(repo, 'tests/test_calc.py'), 'def test_ok():\n    assert True\n');

    const normalizePath = (p) => String(p ?? '').replaceAll('\\', '/').replace(/^\.\//u, '');
    const resolveClassnameFile = (classname) => {
      const parts = classname.split('.').filter(Boolean);
      for (let len = parts.length; len >= 1; len -= 1) {
        const rel = `${parts.slice(0, len).join('/')}.py`;
        if (existsSync(resolve(repo, rel))) return rel;
      }
      return `${parts.join('/')}.py`;
    };

    // (1) JUnit XML estilo pytest com atributo file + entidades XML
    const pytestXml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuites><testsuite name="pytest" tests="2">',
      '  <testcase classname="tests.test_calc" file="tests/test_calc.py" name="test_ac_1_amp_&amp;_&lt;lt&gt;_&quot;q&quot;"/>',
      '  <testcase classname="tests.test_calc" file="tests/test_calc.py" name="test_ac_2_err"><error message="boom">trace &gt; 0</error></testcase>',
      '</testsuite></testsuites>',
    ].join('\n');
    const pytestReportPath = resolve(repo, 'pytest.xml');
    writeFileSync(pytestReportPath, pytestXml);
    const parsedPytest = parseStructuredTestReportFile(pytestReportPath, { normalizePath, resolveClassnameFile });
    assert.deepEqual(parsedPytest, [
      { file: 'tests/test_calc.py', title: 'test_ac_1_amp_&_<lt>_"q"', status: 'passed' },
      { file: 'tests/test_calc.py', title: 'test_ac_2_err', status: 'failed' },
    ]);

    // Symlink deve falhar fechado (null)
    const symReportPath = resolve(repo, 'symlink-report.xml');
    symlinkSync(pytestReportPath, symReportPath);
    assert.equal(parseStructuredTestReportFile(symReportPath, { normalizePath }), null);

    // (2) JUnit XML estilo xunit2 apenas com classname (sem file) com passed, failure, error e skipped
    const xunit2Xml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" tests="4">',
      '  <testcase classname="tests.test_calc.TestSuite" name="test_ac_1_ok"/>',
      '  <testcase classname="tests.test_calc.TestSuite" name="test_ac_2_fail"><failure message="bad">assert 1 == 2</failure></testcase>',
      '  <testcase classname="tests.test_calc.TestSuite" name="test_ac_3_err"><error message="crash">ZeroDivisionError</error></testcase>',
      '  <testcase classname="tests.test_calc.TestSuite" name="test_ac_4_skip"><skipped message="later"/></testcase>',
      '</testsuite>',
    ].join('\n');
    const parsedXunit2 = parseStructuredTestReportContent(xunit2Xml, { normalizePath, resolveClassnameFile });
    assert.deepEqual(parsedXunit2, [
      { file: 'tests/test_calc.py', title: 'test_ac_1_ok', status: 'passed' },
      { file: 'tests/test_calc.py', title: 'test_ac_2_fail', status: 'failed' },
      { file: 'tests/test_calc.py', title: 'test_ac_3_err', status: 'failed' },
      { file: 'tests/test_calc.py', title: 'test_ac_4_skip', status: 'skipped' },
    ]);

    // (3) Entradas malformadas ou não reconhecidas -> null (fail-closed)
    for (const malformed of [
      '',
      '   ',
      '<testsuite><testcase name="trunc"',
      '<testsuite><testcase name="mismatch"></testsuite>',
      '<testsuite><testcase name="unclosed_quote" file="tests/a.py/></testsuite>',
      '<other><item/></other>',
      '{"schema": "broken"',
      '{"foo":"bar"}',
      'not xml or json at all',
    ]) {
      assert.equal(parseStructuredTestReportContent(malformed, { normalizePath }), null, `Deveria falhar fechado para: ${malformed}`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

async function setupPythonPytestRepo(repo) {
  mkdirSync(resolve(repo, 'pkg'), { recursive: true });
  mkdirSync(resolve(repo, 'tests'), { recursive: true });
  mkdirSync(resolve(repo, 'bin'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });

  writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
  writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n');
  writeFileSync(resolve(repo, 'tests/test_calc.py'), 'def test_base():\n    assert 1 == 1\n');
  const mockPytestPath = resolve(repo, 'bin/pytest');
  writeFileSync(mockPytestPath, [
    '#!/usr/bin/env node',
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { delimiter, resolve } from 'node:path';",
    'const xmlArg = process.argv.find((a) => a.startsWith("--junitxml="));',
    'if (!xmlArg) { console.error("missing --junitxml"); process.exit(2); }',
    'const xmlOut = xmlArg.slice("--junitxml=".length);',
    'const fixture = readFileSync(resolve(process.cwd(), ".harness/runtime/mock-junit.xml"), "utf8");',
    'writeFileSync(xmlOut, fixture, "utf8");',
  ].join('\n') + '\n');
  chmodSync(mockPytestPath, 0o755);

  const configPath = resolve(repo, '.harness/config/project.json');
  const writeCfg = (obj) => writeFileSync(configPath, `${JSON.stringify(obj, null, 2)}\n`);
  writeCfg({ sourceRoots: ['pkg', 'tests'], testCommand: ['./bin/pytest'] });
  initGitRepo(repo, { initArgs: [], email: 'test@aegis.local', name: 'Aegis Test', add: ['.'], message: 'init python repo', stdio: 'ignore' });

  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  const data = contractData({
    scope: ['Ajustar soma e cobertura Python.'],
    authorizedFiles: ['pkg/calc.py', 'tests/test_calc.py'],
    scenarios: [
      ['soma', 'dois inteiros positivos', 'chama add', 'retorna a soma'],
      ['zero', 'soma com zero', 'chama add', 'retorna o próprio valor'],
    ],
  });
  writeContractFixture(contractPath, data);
  const verified = verifyContract({ repositoryRoot: repo, contractPath, sourceRoots: ['pkg', 'tests'] });
  assert.equal(verified.ok, true, `Contrato Python deveria validar: ${JSON.stringify(verified.errors)}`);
  await writeContractVerificationStamp({
    stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
    contractData: data,
    sourceRoots: ['pkg', 'tests'],
    authorizedPaths: verified.authorizedPaths,
    baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  });
  writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b + 0\n');
  writeFileSync(resolve(repo, 'tests/test_calc.py'), 'def test_ac_1_soma():\n    assert 2 + 3 == 5\ndef test_ac_2_limite():\n    assert 2 + 0 == 2\n');
  return { contractPath, writeCfg };
}

test('AC-3: runProductCheck ponta-a-ponta para Python com pytest/--junitxml, AC_1 e anti-trapaça', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac3-'));
  try {
    const { contractPath, writeCfg } = await setupPythonPytestRepo(repo);
    const writeMockJunit = (xml) => writeFileSync(resolve(repo, '.harness/runtime/mock-junit.xml'), xml);
    const assertTestStageFail = (xml, expectedDetail) => {
      writeMockJunit(xml);
      const res = runProductCheck({ repositoryRoot: repo, contractPath });
      const stage = res.results.find((r) => r.name === 'product_tests');
      assert.equal(stage?.code, 'TEST_COVERAGE_OR_INTEGRITY_FAILED');
      if (expectedDetail) assert.ok(stage?.details.some((d) => d.includes(expectedDetail)));
    };

    writeMockJunit([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" tests="2">',
      '  <testcase classname="tests.test_calc" name="test_ac_1_soma"/>',
      '  <testcase classname="tests.test_calc" name="test_ac_2_limite"/>',
      '</testsuite>',
    ].join('\n'));
    const passRes = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(passRes.ok, true, `Esperado PASS com pytest/--junitxml: ${JSON.stringify(passRes)}`);
    assert.equal(passRes.results.find((r) => r.name === 'product_tests')?.code, 'PASS');
    assert.ok(passRes.warnings.some((w) => w.includes('typecheck não configurado')), JSON.stringify(passRes.warnings));
    assert.ok(passRes.warnings.some((w) => w.includes('lint não configurado')), JSON.stringify(passRes.warnings));
    assert.equal(passRes.results.some((r) => r.name === 'eslint' || r.name === 'typecheck'), false);

    assertTestStageFail([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" tests="2">',
      '  <testcase classname="tests.test_calc" name="test_ac_10_outro"/>',
      '  <testcase classname="tests.test_calc" name="test_ac_2_limite"/>',
      '</testsuite>',
    ].join('\n'));
    assertTestStageFail([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" tests="2">',
      '  <testcase classname="tests.test_calc" name="test_ac_1_soma"/>',
      '  <testcase classname="tests.test_calc" name="test_ac_2_limite"><skipped message="wip"/></testcase>',
      '</testsuite>',
    ].join('\n'), 'skipped/todo');
    assertTestStageFail([
      '<?xml version="1.0" encoding="utf-8"?>',
      '<testsuite name="pytest" tests="2">',
      '  <testcase classname="tests.test_other" file="tests/test_other.py" name="test_ac_1_soma"/>',
      '  <testcase classname="tests.test_other" file="tests/test_other.py" name="test_ac_2_limite"/>',
      '</testsuite>',
    ].join('\n'), 'arquivo fantasma');

    writeCfg({ sourceRoots: ['pkg', 'tests'] });
    const unconfRes = runProductCheck({ repositoryRoot: repo, contractPath, allowOutsidePaths: ['.harness/config/project.json'] });
    const unconfStage = unconfRes.results.find((r) => r.name === 'product_tests');
    assert.equal(unconfRes.ok, false);
    assert.equal(unconfStage?.code, 'TESTS_RUNNER_NOT_CONFIGURED');
    assert.ok(unconfStage?.fixHint?.includes('testCommand') && unconfStage?.fixHint?.includes('.harness/config/project.json'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: diff_guard Python bloqueia supressões cegas e permite nomeadas/strings literais', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac4-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['pkg'], testCommand: null }));
    writeFileSync(resolve(repo, 'pkg/mod.py'), 'def base() -> int:\n    return 1\n');

    initGitRepo(repo, { initArgs: [], email: 'test@aegis.local', name: 'Aegis Test', add: ['.'], message: 'init', stdio: 'ignore' });

    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const allowPaths = ['pkg/mod.py'];

    // (a) Supressões cegas adicionadas no diff -> DIFF_GUARD_VIOLATION com arquivo e linha
    writeFileSync(resolve(repo, 'pkg/mod.py'), [
      'def base() -> int:',
      '    return 1',
      'x = 1  # noqa',
      'y = 2  # type: ignore',
      'z = 3  # ruff: noqa',
      'w = 4  # pylint: disable=all',
    ].join('\n') + '\n');

    const failRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const failGuard = failRes.results.find((r) => r.name === 'diff_guard');
    assert.equal(failGuard?.ok, false);
    assert.equal(failGuard?.code, 'DIFF_GUARD_VIOLATION');
    for (const expectedLoc of ['pkg/mod.py:L3', 'pkg/mod.py:L4', 'pkg/mod.py:L5', 'pkg/mod.py:L6']) {
      assert.ok(
        failGuard?.details.some((d) => d.includes(expectedLoc)),
        `Esperada violação em ${expectedLoc}, got: ${JSON.stringify(failGuard?.details)}`,
      );
    }

    // (b) Supressões nomeadas + literais de string -> PASS sem falsos positivos
    writeFileSync(resolve(repo, 'pkg/mod.py'), [
      'def base() -> int:',
      '    return 1',
      'msg = "# noqa"',
      'doc = """# type: ignore"""',
      'a = 1  # noqa: E501',
      'b = 2  # type: ignore[arg-type]',
    ].join('\n') + '\n');

    const passRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const passGuard = passRes.results.find((r) => r.name === 'diff_guard');
    assert.equal(passGuard?.ok, true, `Falso positivo no diff_guard: ${JSON.stringify(passGuard?.details)}`);
    assert.equal(passRes.ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: Onboarding e diagnóstico universal para projeto Python puro', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac5-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, 'tests'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });

    writeFileSync(resolve(repo, 'pyproject.toml'), [
      '[project]',
      'name = "py-service"',
      'dependencies = ["fastapi>=0.115"]',
      '',
      '[dependency-groups]',
      'dev = ["pytest>=8.0", "ruff>=0.6", "mypy>=1.11"]',
      '',
      '[tool.ruff]',
      'line-length = 100',
      '',
      '[tool.mypy]',
      'strict = true',
    ].join('\n') + '\n');
    writeFileSync(resolve(repo, 'uv.lock'), 'version = 1\n');
    writeFileSync(resolve(repo, 'pkg/app.py'), 'def health() -> str:\n    return "ok"\n');
    writeFileSync(resolve(repo, 'tests/test_app.py'), 'def test_health():\n    assert True\n');
    // Harness vendorizado em lib/ não é produto Python: fora das raízes, protegido
    mkdirSync(resolve(repo, 'lib'), { recursive: true });
    writeFileSync(resolve(repo, 'lib/aegis_cli.mjs'), 'export {};\n');

    const plan = analyzeProjectForInit(repo);
    assert.equal(plan.sourceRoots.includes('lib'), false, `lib/ do harness não deve ser raiz: ${JSON.stringify(plan.sourceRoots)}`);
    assert.ok(plan.projectConfig.protectedPaths?.includes('lib/'));
    assert.ok(plan.sourceRoots.includes('pkg') && plan.sourceRoots.includes('tests'), `sourceRoots inesperados: ${JSON.stringify(plan.sourceRoots)}`);
    assert.ok(plan.projectConfig.protectedPaths?.includes('pyproject.toml'));
    assert.ok(plan.projectConfig.protectedPaths?.includes('uv.lock'));
    assert.deepEqual(plan.projectConfig.testCommand, ['uv', 'run', 'pytest']);
    assert.deepEqual(plan.projectConfig.lintCommand, ['ruff', 'check', '.']);
    assert.deepEqual(plan.projectConfig.typecheckCommand, ['mypy', '.']);
    assert.ok(plan.architectureMarkdown.includes('Python') && plan.architectureMarkdown.includes('fastapi'));
    assert.equal(plan.architectureMarkdown.includes('JavaScript'), false, `ARCHITECTURE.md Python não deve citar JavaScript: ${plan.architectureMarkdown}`);

    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify(plan.projectConfig, null, 2)}\n`);
    const diag = inspectHarnessDiagnostics(repo);
    assert.deepEqual(diag.ecosystems, ['python']);
    assert.equal(diag.testRunner, 'pytest');
    assert.equal(diag.lintMode, 'delegated');
    assert.equal(
      diag.warnings.some((w) => w.includes('node_modules ausente')),
      false,
      `Aviso falso de node_modules ausente em repo Python: ${JSON.stringify(diag.warnings)}`,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-6: Degradação explícita de AST e metadados poliglotas em brief.md', () => {
  const polyRepo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac6-poly-'));
  const jsRepo = mkdtempSync(resolve(tmpdir(), 'aegis-univ-ac6-js-'));
  try {
    mkdirSync(resolve(polyRepo, 'pkg'), { recursive: true });
    mkdirSync(resolve(polyRepo, 'tests'), { recursive: true });
    writeFileSync(resolve(polyRepo, 'pkg/app.py'), 'def serve_app() -> str:\n    return "ok"\n');
    writeFileSync(resolve(polyRepo, 'tests/test_app.py'), 'def test_serve_app():\n    assert True\n');
    writeFileSync(resolve(polyRepo, 'tests/conftest.py'), 'import pytest\n');
    writeFileSync(resolve(polyRepo, 'pkg/main.go'), 'package main\nfunc main() {}\n');
    writeFileSync(resolve(polyRepo, 'pkg/lib.rs'), 'pub fn greet() -> i32 { 42 }\n');

    const polyObs = observeWorkspace(polyRepo, { sourceRoots: ['pkg', 'tests'] });
    const polyBrief = buildDemandBrief({
      repositoryRoot: polyRepo,
      intent: 'Atualizar pkg/app.py, pkg/main.go e pkg/lib.rs',
      workspaceObservation: polyObs,
    });
    const polyMd = renderBriefMarkdown(polyBrief);
    assert.equal(polyMd.includes('```python'), false, 'brief não empurra trecho python');
    assert.equal(polyMd.includes('```go'), false, 'brief não empurra trecho go');
    assert.equal(polyMd.includes('```rust'), false, 'brief não empurra trecho rust');
    assert.ok(polyBrief.relatedTests.includes('tests/test_app.py'), `Esperado tests/test_app.py em relatedTests: ${JSON.stringify(polyBrief.relatedTests)}`);
    assert.ok(polyMd.includes('tests/test_app.py'));
    assert.ok(polyMd.includes('Setup de testes:** `tests/conftest.py`'), 'Esperado tests/conftest.py como setup de testes');
    assert.ok(polyMd.includes('Modo degradado AST'), 'Esperado aviso explícito de modo degradado AST');

    mkdirSync(resolve(jsRepo, 'src'), { recursive: true });
    writeFileSync(resolve(jsRepo, 'src/app.ts'), 'export function serve(): string { return "ok"; }\n');
    writeFileSync(resolve(jsRepo, 'src/app.test.ts'), 'import { serve } from "./app.ts";\n');
    const jsObs = observeWorkspace(jsRepo, { sourceRoots: ['src'] });
    const jsBrief = buildDemandBrief({
      repositoryRoot: jsRepo,
      intent: 'Atualizar src/app.ts',
      workspaceObservation: jsObs,
    });
    const jsMd = renderBriefMarkdown(jsBrief);
    assert.equal(jsMd.includes('Modo degradado AST'), false, 'Aviso de modo degradado AST não deve aparecer em workspace puramente JS/TS');
  } finally {
    rmSync(polyRepo, { recursive: true, force: true });
    rmSync(jsRepo, { recursive: true, force: true });
  }
});

test('AC-1: Adaptador oficial Python (python3 -I + ast) em lote extrai símbolos, imports e identificadores e degrada limpo', () => {
  const serviceCode = [
    'from .helper import calc_tax',
    'import json',
    '',
    '__all__ = ["compute_order", "OrderProcessor", "DEFAULT_TAX_RATE"]',
    'DEFAULT_TAX_RATE = 15',
    '',
    'def compute_order(',
    '    amount: int,',
    '    rate: int,',
    ') -> int:',
    '    """Calcula total do pedido."""',
    '    # calc_tax comentario enganoso',
    '    note = "calc_tax"',
    '    return calc_tax(amount, rate)',
    '',
    'async def fetch_remote(url: str) -> str:',
    '    return json.dumps({"url": url})',
    '',
    'class OrderProcessor:',
    '    def __init__(self, rate: int):',
    '        self.rate = rate',
    '    def run(self, amount: int) -> int:',
    '        return calc_tax(amount, self.rate)',
    '    def _internal_secret(self) -> None:',
    '        pass',
    '',
    'def unlisted_helper() -> int:',
    '    return 1',
  ].join('\n');
  const brokenCode = 'def broken(:\n    pass\n';
  const records = [
    { path: 'pkg/service.py', text: serviceCode },
    { path: 'pkg/broken.py', text: brokenCode },
  ];

  const astAnalysis = analyzeFilesWithAstAdapters(records);
  assert.equal(astAnalysis.activeExtensions.has('.py'), true);
  assert.equal(astAnalysis.degradedExtensions.has('.py'), false);
  assert.equal(astAnalysis.byPath.get('pkg/broken.py')?.ok, false);
  assert.deepEqual(extractFileSymbols('pkg/broken.py', brokenCode, { astAnalysis }), []);

  const syms = extractFileSymbols('pkg/service.py', serviceCode, { astAnalysis });
  const computeOrder = syms.find((s) => s.name === 'compute_order');
  assert.ok(computeOrder);
  assert.equal(computeOrder.kind, 'FUNCTION');
  assert.equal(computeOrder.startLine, 7);
  assert.equal(computeOrder.endLine, 14);
  assert.equal(computeOrder.exported, true);
  assert.ok(computeOrder.signature.includes('def compute_order(') && !computeOrder.signature.includes('return calc_tax'));
  assert.ok(computeOrder.docComment?.includes('Calcula total do pedido.'));

  const fetchRemote = syms.find((s) => s.name === 'fetch_remote');
  assert.ok(fetchRemote);
  assert.ok(fetchRemote.signature.startsWith('async def fetch_remote'));
  assert.equal(fetchRemote.exported, false);

  const processor = syms.find((s) => s.name === 'OrderProcessor');
  assert.ok(processor);
  assert.equal(processor.kind, 'CLASS');
  assert.equal(processor.exported, true);
  assert.ok(processor.signature.includes('def run(') && !processor.signature.includes('_internal_secret'));

  const rateConst = syms.find((s) => s.name === 'DEFAULT_TAX_RATE');
  assert.equal(rateConst?.kind, 'CONST');
  assert.equal(rateConst?.exported, true);

  const unlisted = syms.find((s) => s.name === 'unlisted_helper');
  assert.equal(unlisted?.exported, false);

  const imports = extractAstImports('pkg/service.py', serviceCode, { astAnalysis });
  const relImport = imports.find((i) => i.specifier === '.helper');
  assert.deepEqual(relImport, { specifier: '.helper', names: ['calc_tax'] });
  assert.ok(imports.some((i) => i.specifier === 'json'));

  const idLines = extractAstIdentifierLines('pkg/service.py', serviceCode, { astAnalysis });
  const calcLines = idLines.get('calc_tax') ?? [];
  assert.ok(calcLines.includes(1) && calcLines.includes(14) && calcLines.includes(23), `Linhas esperadas para calc_tax: ${JSON.stringify(calcLines)}`);
  assert.equal(calcLines.includes(12), false, 'Não deve registrar comentário # calc_tax');
  assert.equal(calcLines.includes(13), false, 'Não deve registrar string literal "calc_tax"');

  const degraded = analyzeFilesWithAstAdapters([records[0]], { pythonBin: 'aegis-nonexistent-python' });
  assert.equal(degraded.degradedExtensions.has('.py'), true);
  assert.equal(degraded.activeExtensions.has('.py'), false);
  assert.deepEqual(extractFileSymbols('pkg/service.py', serviceCode, { pythonBin: 'aegis-nonexistent-python' }), []);
});

test('AC-3: Protocolo plugável astAdapters (Rust/externo), proteção JS/TS, sanitização de env e falha fechada', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-ast-ac3-rs-'));
  const prevSecret = process.env['OPENCODE_API_KEY'];
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    const okAdapter = resolve(repo, 'rust_adapter_ok.mjs');
    const badJsonAdapter = resolve(repo, 'rust_adapter_bad_json.mjs');
    const badSchemaAdapter = resolve(repo, 'rust_adapter_bad_schema.mjs');
    const slowAdapter = resolve(repo, 'rust_adapter_slow.mjs');

    writeFileSync(okAdapter, [
      "import { readFileSync } from 'node:fs';",
      "import process from 'node:process';",
      "if (process.env.OPENCODE_API_KEY) process.exit(42);",
      "const req = JSON.parse(readFileSync(0, 'utf8'));",
      'const files = {};',
      'for (const f of req.files) {',
      '  files[f.path] = {',
      '    ok: true,',
      "    symbols: [{ name: 'run_engine', kind: 'FUNCTION', startLine: 1, endLine: 3, exported: true, signature: 'pub fn run_engine() -> i32' }],",
      "    imports: [{ specifier: 'crate::math', names: ['sum'] }],",
      '    identifiers: { run_engine: [1] },',
      '  };',
      '}',
      "process.stdout.write(JSON.stringify({ schema: 'aegis.ast_adapter.v1', files }));",
    ].join('\n'));
    writeFileSync(badJsonAdapter, "import process from 'node:process'; process.stdout.write('{not-json');");
    writeFileSync(badSchemaAdapter, "import process from 'node:process'; process.stdout.write(JSON.stringify({ schema: 'wrong.v1', files: {} }));");
    writeFileSync(slowAdapter, 'const end = Date.now() + 600; while (Date.now() < end) {}');

    const rustCode = 'pub fn run_engine() -> i32 {\n    42\n}\n';
    writeFileSync(resolve(repo, 'pkg/engine.rs'), rustCode);
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'],
      astAdapters: { '.rs': [process.execPath, okAdapter] },
    }, null, 2));

    process.env['OPENCODE_API_KEY'] = 'oc_sk_fake_secret_must_not_leak_99999';
    const cfg = loadProjectConfig(repo);
    assert.deepEqual(cfg.astAdapters, { '.rs': [process.execPath, okAdapter] });
    const obs = observeWorkspace(repo, { sourceRoots: ['pkg'] });
    assert.equal(obs.astAnalysis?.activeExtensions.has('.rs'), true);
    assert.equal(obs.astAnalysis?.degradedExtensions.has('.rs'), false);
    assert.ok(obs.workspaceSkeleton?.symbols.some((s) => s.name === 'run_engine' && s.path === 'pkg/engine.rs'));
    assert.deepEqual(extractAstImports('pkg/engine.rs', rustCode, { astAnalysis: obs.astAnalysis }), [{ specifier: 'crate::math', names: ['sum'] }]);
    assert.deepEqual(extractAstIdentifierLines('pkg/engine.rs', rustCode, { astAnalysis: obs.astAnalysis }).get('run_engine'), [1]);

    const rsRecord = [{ path: 'pkg/engine.rs', text: rustCode }];
    for (const [label, script, timeoutMs] of [
      ['bad-json', badJsonAdapter, 5_000],
      ['bad-schema', badSchemaAdapter, 5_000],
      ['timeout', slowAdapter, 100],
    ]) {
      const failRes = analyzeFilesWithAstAdapters(rsRecord, {
        astAdapters: { '.rs': [process.execPath, String(script)] },
        timeoutMs: Number(timeoutMs),
      });
      assert.equal(failRes.degradedExtensions.has('.rs'), true, `Esperado fail-closed para ${label}`);
      assert.equal(failRes.byPath.size, 0, `byPath deve estar vazio para ${label}`);
    }

    assert.equal(isReservedJsTsExtension('.ts'), true);
    assert.equal(isReservedJsTsExtension('.rs'), false);

    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'],
      astAdapters: { '.ts': [process.execPath, okAdapter] },
    }));
    assert.throws(() => loadProjectConfig(repo), /invalid_project_config:astAdapters_reserved_extension/u);

    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'],
      astAdapters: { '.rs': [] },
    }));
    assert.throws(() => loadProjectConfig(repo), /invalid_project_config:astAdapters/u);
  } finally {
    if (prevSecret === undefined) Reflect.deleteProperty(process.env, 'OPENCODE_API_KEY');
    else process.env['OPENCODE_API_KEY'] = prevSecret;
    rmSync(repo, { recursive: true, force: true });
  }
});

async function setupPythonAstCheckRepo(repo) {
  mkdirSync(resolve(repo, 'pkg'), { recursive: true });
  mkdirSync(resolve(repo, 'tests'), { recursive: true });
  mkdirSync(resolve(repo, 'bin'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });

  const mockPytestPath = resolve(repo, 'bin/pytest');
  writeFileSync(mockPytestPath, [
    `#!${process.execPath}`,
    "import { writeFileSync } from 'node:fs';",
    "import process from 'node:process';",
    "const xmlArg = process.argv.find((a) => a.startsWith('--junitxml='));",
    'if (xmlArg) {',
    "  const xmlPath = xmlArg.slice('--junitxml='.length);",
    '  writeFileSync(xmlPath, [',
    '    \'<testsuite name="pytest" tests="2" failures="0" errors="0" skipped="0">\',',
    '    \'  <testcase classname="tests.test_calc" name="test_AC_1_adds_numbers"/>\',',
    '    \'  <testcase classname="tests.test_calc" name="test_AC_2_deterministic_and_raises"/>\',',
    "    '</testsuite>',",
    "  ].join('\\n'), 'utf8');",
    '}',
  ].join('\n'));
  chmodSync(mockPytestPath, 0o755);

  writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
    sourceRoots: ['pkg', 'tests'], typecheckCommand: null, lintCommand: null, testCommand: ['./bin/pytest'],
  }, null, 2));
  writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n');
  writeFileSync(resolve(repo, 'tests/test_calc.py'), 'def test_baseline():\n    assert 1 + 2 == 3\n');
  initGitRepo(repo, { initArgs: [], email: 'test@example.com', name: 'Test', add: ['.'], message: 'init', stdio: 'ignore' });

  const contractPath = resolve(repo, '.harness/runtime/contract.md');
  const data = contractData({
    scope: ['Validar add e compute em Python.'],
    authorizedFiles: ['pkg/calc.py', 'tests/test_calc.py'],
    decisions: ['Usar adaptador AST Python oficial.'],
    scenarios: [
      ['Soma', '2 e 3', 'add', '5'],
      ['Determinismo', '7', 'compute', 'determinístico'],
    ],
  });
  writeContractFixture(contractPath, data);
  const verified = verifyContract({ repositoryRoot: repo, contractPath, sourceRoots: ['pkg', 'tests'] });
  assert.equal(verified.ok, true, `Contrato Python AC-4 deveria validar: ${JSON.stringify(verified.errors)}`);
  await writeContractVerificationStamp({
    stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
    contractData: data,
    sourceRoots: ['pkg', 'tests'],
    authorizedPaths: verified.authorizedPaths,
    baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  });
  writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n\ndef compute(x: int) -> int:\n    if x < 0:\n        raise ValueError("neg")\n    return x * 2\n');
  return contractPath;
}

test('AC-4: Inspeção AST de testes Python bloqueia vazios, sem asserção, tautologias e @pytest.mark.only em inspectTestFileAssertions e runProductCheck', async () => {
  const badPyTest = [
    'import pytest', '', 'def test_empty():', '    pass', '', 'def test_ellipsis():', '    ...',
    '', 'def test_no_assert():', '    x = 1 + 1', '', 'def test_taut_true():', '    assert True',
    '', 'def test_taut_lit():', '    assert 1 == 1', '', 'def test_taut_same_ref(val):', '    assert val == val',
    '', '@pytest.mark.only', 'def test_only_case():', '    assert add(2, 3) == 5',
  ].join('\n');

  const badInspection = inspectTestFileAssertions('tests/test_bad.py', badPyTest);
  assert.equal(badInspection.onlyViolations.length, 1, `Esperada 1 violação only: ${JSON.stringify(badInspection.onlyViolations)}`);
  assert.equal(badInspection.assertionViolations.length, 6, `Esperadas 6 violações de asserção/tautologia: ${JSON.stringify(badInspection.assertionViolations)}`);

  const goodPyTest = [
    'import pytest', 'from pkg.calc import add, compute', '',
    'def test_AC_1_adds_numbers():', '    assert add(2, 3) == 5', '',
    'def test_AC_2_deterministic_and_raises():', '    x = 7', '    assert compute(x) == compute(x)',
    '    with pytest.raises(ValueError):', '        compute(-1)',
  ].join('\n');

  const goodInspection = inspectTestFileAssertions('tests/test_good.py', goodPyTest);
  assert.deepEqual(goodInspection.onlyViolations, []);
  assert.deepEqual(goodInspection.assertionViolations, []);
  assert.deepEqual(extractActiveTestCases('tests/test_good.py', goodPyTest), {
    caseCount: 2,
    titles: ['test_AC_1_adds_numbers', 'test_AC_2_deterministic_and_raises'],
  });

  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-ast-ac4-py-'));
  try {
    const contractPath = await setupPythonAstCheckRepo(repo);
    writeFileSync(resolve(repo, 'tests/test_calc.py'), [
      'import pytest', '@pytest.mark.only', 'def test_AC_1_adds_numbers():', '    assert True',
      'def test_AC_2_deterministic_and_raises():', '    assert 1 == 1',
    ].join('\n') + '\n');
    const failCheck = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(failCheck.ok, false);
    const failTestsStage = failCheck.results.find((r) => r.name === 'product_tests');
    assert.equal(failTestsStage?.code, 'TEST_COVERAGE_OR_INTEGRITY_FAILED');

    writeFileSync(resolve(repo, 'tests/test_calc.py'), `${goodPyTest}\n`);
    const passCheck = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(passCheck.ok, true, `Esperado PASS em Python legítimo: ${JSON.stringify(passCheck.results)}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: Integração no brief.md para Python com imports 1-hop, chamadores AST reais e degradação seletiva', () => {
  const pyRepo = mkdtempSync(resolve(tmpdir(), 'aegis-ast-ac5-py-'));
  const mixedRepo = mkdtempSync(resolve(tmpdir(), 'aegis-ast-ac5-mixed-'));
  try {
    mkdirSync(resolve(pyRepo, 'pkg'), { recursive: true });
    writeFileSync(resolve(pyRepo, 'pkg/helper.py'), [
      'def compute_total(price: int, tax: int) -> int:',
      '    return price + tax',
      '',
      'def ghost_symbol() -> int:',
      '    return 0',
    ].join('\n') + '\n');
    writeFileSync(resolve(pyRepo, 'pkg/service.py'), [
      'from .helper import compute_total',
      '',
      'def checkout_order(price: int) -> int:',
      '    # ghost_symbol comentario falso',
      '    label = "ghost_symbol"',
      '    return compute_total(price, 10) if label else 0',
    ].join('\n') + '\n');

    const pyObs = observeWorkspace(pyRepo, { sourceRoots: ['pkg'] });
    const serviceBrief = buildDemandBrief({
      repositoryRoot: pyRepo,
      intent: 'Ajustar checkout_order em pkg/service.py',
      workspaceObservation: pyObs,
      explicitTargetPaths: ['pkg/service.py'],
    });
    assert.ok(serviceBrief.directImports.some((s) => s.path === 'pkg/helper.py' && s.name === 'compute_total'), `Esperado compute_total em directImports: ${JSON.stringify(serviceBrief.directImports)}`);
    assert.deepEqual(serviceBrief.coverage.nonAstCodeExts, []);
    const serviceMd = renderBriefMarkdown(serviceBrief);
    assert.equal(serviceMd.includes('Modo degradado AST'), false, 'Workspace Python puro não deve exibir Modo degradado AST');

    const helperBrief = buildDemandBrief({
      repositoryRoot: pyRepo,
      intent: 'Revisar pkg/helper.py',
      workspaceObservation: pyObs,
      explicitTargetPaths: ['pkg/helper.py'],
    });
    const totalCaller = helperBrief.directCallers.find((c) => c.symbol === 'compute_total');
    assert.ok(totalCaller?.locations.some((loc) => loc.startsWith('pkg/service.py:L')), `Esperado caller real de compute_total: ${JSON.stringify(helperBrief.directCallers)}`);
    assert.equal(helperBrief.directCallers.some((c) => c.symbol === 'ghost_symbol'), false, `Não deve reportar comentário/string como caller: ${JSON.stringify(helperBrief.directCallers)}`);

    mkdirSync(resolve(mixedRepo, 'pkg'), { recursive: true });
    writeFileSync(resolve(mixedRepo, 'pkg/app.py'), 'def run_app() -> str:\n    return "ok"\n');
    writeFileSync(resolve(mixedRepo, 'pkg/lib.rs'), 'pub fn native_fn() -> i32 { 1 }\n');
    const mixedObs = observeWorkspace(mixedRepo, { sourceRoots: ['pkg'] });
    const mixedBrief = buildDemandBrief({
      repositoryRoot: mixedRepo,
      intent: 'Atualizar pkg/app.py e pkg/lib.rs',
      workspaceObservation: mixedObs,
    });
    assert.deepEqual(mixedBrief.coverage.nonAstCodeExts, ['.rs']);
    assert.deepEqual(getDegradedAstExtensions(['pkg/app.py', 'pkg/lib.rs'], { astAnalysis: mixedObs.astAnalysis }), ['.rs']);
    const mixedMd = renderBriefMarkdown(mixedBrief);
    const degradedLine = mixedMd.split('\n').find((l) => l.includes('Modo degradado AST')) ?? '';
    assert.ok(degradedLine.includes('`.rs`'), `Esperado .rs na linha degradada: ${degradedLine}`);
    assert.equal(degradedLine.includes('`.py`'), false, `Não deve listar .py na linha degradada: ${degradedLine}`);
  } finally {
    rmSync(pyRepo, { recursive: true, force: true });
    rmSync(mixedRepo, { recursive: true, force: true });
  }
});

test('AC-6: Reúso explícito de lote astAnalysis sem estado global, determinismo, diagnóstico e preservação de exports', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-ast-ac6-batch-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    const counterPath = resolve(repo, 'invocations.txt');
    const countingAdapter = resolve(repo, 'counting_adapter.mjs');
    writeFileSync(counterPath, '0', 'utf8');
    writeFileSync(countingAdapter, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import process from 'node:process';",
      `const count = Number.parseInt(readFileSync(${JSON.stringify(counterPath)}, 'utf8').trim() || '0', 10) + 1;`,
      `writeFileSync(${JSON.stringify(counterPath)}, String(count), 'utf8');`,
      "const req = JSON.parse(readFileSync(0, 'utf8'));",
      'const files = {};',
      'for (const f of req.files) {',
      '  files[f.path] = {',
      '    ok: true,',
      "    symbols: [{ name: 'compute_rs', kind: 'FUNCTION', startLine: 1, endLine: 2, exported: true, signature: 'pub fn compute_rs() -> i32' }],",
      "    imports: [{ specifier: 'std::fmt', names: [] }],",
      '    identifiers: { compute_rs: [1] },',
      '  };',
      '}',
      "process.stdout.write(JSON.stringify({ schema: 'aegis.ast_adapter.v1', files }));",
    ].join('\n'));

    const astAdapters = { '.rs': [process.execPath, countingAdapter] };
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'],
      astAdapters,
    }, null, 2));
    const rsRecord = { path: 'pkg/lib.rs', text: 'pub fn compute_rs() -> i32 {\n    1\n}\n' };

    const astAnalysis = analyzeFilesWithAstAdapters([rsRecord], { astAdapters });
    const sk = buildWorkspaceSkeleton([rsRecord], { astAnalysis, astAdapters });
    assert.equal(sk.symbolCount, 1);
    assert.equal(extractAstImports(rsRecord.path, rsRecord.text, { astAnalysis, astAdapters }).length, 1);
    assert.deepEqual(extractAstIdentifierLines(rsRecord.path, rsRecord.text, { astAnalysis, astAdapters }).get('compute_rs'), [1]);
    assert.equal(readFileSync(counterPath, 'utf8').trim(), '1', 'Adaptador externo deve ser invocado exatamente 1 vez com reúso explícito de astAnalysis');

    const pyRecords = [{ path: 'pkg/math_ops.py', text: 'def calc_sum(a: int, b: int) -> int:\n    return a + b\n' }];
    const sk1 = buildWorkspaceSkeleton(pyRecords);
    const sk2 = buildWorkspaceSkeleton(pyRecords);
    assert.equal(sk1.digest, sk2.digest);
    assert.deepEqual(Object.keys(sk1).sort(), ['adapterImports', 'cacheKey', 'degraded', 'digest', 'schema', 'symbolCount', 'symbols']);
    assert.equal(sk1.digest, canonicalDigest({ schema: sk1.schema, symbolCount: sk1.symbolCount, symbols: sk1.symbols, degraded: sk1.degraded, adapterImports: sk1.adapterImports, cacheKey: sk1.cacheKey }));

    const diag = inspectHarnessDiagnostics(repo);
    assert.equal(diag.astAdapters?.python === null || typeof diag.astAdapters?.python === 'boolean', true);
    assert.deepEqual(diag.astAdapters?.configured, ['.rs']);
    assert.deepEqual(probeAstAdapters({ astAdapters, astLanguages: diag.astLanguages?.effective }), diag.astAdapters);

    const skeletonExports = Object.keys(await import('../../../lib/workspace_skeleton.mjs')).sort();
    assert.deepEqual(skeletonExports, [
      'buildWorkspaceSkeleton',
      'computeSkeletonCacheKey',
      'extractActiveTestCases',
      'extractAstIdentifierLines',
      'extractAstImports',
      'extractFileSymbols',
      'extractJsTsComments',
      'inspectTestFileAssertions',
      'loadTsconfigPathAliases',
      'readTsconfigPathOptions',
      'scanStructuralIntentMatches',
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function seedHtmlCssBashRepo(repo) {
  mkdirSync(resolve(repo, 'src/web'), { recursive: true });
  mkdirSync(resolve(repo, 'src/scripts'), { recursive: true });
  const htmlFiller = Array.from({ length: 120 }, (_, i) => `<section id="blk-${i}"><p>Standard layout block number ${i} with generic markup content.</p></section>`).join('\n');
  const cssFiller = Array.from({ length: 120 }, (_, i) => `.layout-block-${i} { margin: ${i}px; padding: 4px; display: block; }`).join('\n');
  writeFileSync(resolve(repo, 'src/web/index.html'), `<!doctype html>\n<html><body><main>Home</main>\n${htmlFiller}\n</body></html>\n`);
  writeFileSync(resolve(repo, 'src/web/checkout.html'), '<!doctype html>\n<html><body>\n<form data-checkout-form="true" action="/pay"><button type="submit">Pay</button></form>\n</body></html>\n');
  writeFileSync(resolve(repo, 'src/web/landing.htm'), '<!doctype html>\n<html><body><h1>Landing</h1></body></html>\n');
  writeFileSync(resolve(repo, 'src/web/palette.css'), ':root {\n  --color-palette-primary: #1a73e8;\n  --color-palette-surface: #ffffff;\n}\n.color-palette { color: var(--color-palette-primary); }\n');
  writeFileSync(resolve(repo, 'src/web/base.css'), `${cssFiller}\n`);
  writeFileSync(resolve(repo, 'src/scripts/entrypoint.bash'), '#!/usr/bin/env bash\nset -euo pipefail\necho "entry"\n');
  writeFileSync(resolve(repo, 'src/scripts/deploy.bash'), '#!/usr/bin/env bash\nset -euo pipefail\necho "deploy"\n');
  writeFileSync(resolve(repo, 'src/scripts/deploy.bats'), '@test "deploy prints ok" {\n  [ 1 -eq 1 ]\n}\n');
}

test('AC-101: Discovery e highlight de HTML, CSS e Bash no brief', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-html-bash-ac101-'));
  try {
    seedHtmlCssBashRepo(repo);

    assert.equal(isEntrypointPath('web/index.html'), true);
    assert.equal(isEntrypointPath('web/index.htm'), true);
    assert.equal(isEntrypointPath('scripts/entrypoint.bash'), true);
    assert.equal(isEntrypointPath('web/checkout.html'), false);

    const obs = observeWorkspace(repo, { sourceRoots: ['src'] });
    assert.ok(obs.discovery.scannedBytes > 14_336, `Fixture deve exceder 14 KB (atual: ${obs.discovery.scannedBytes})`);
    const textFiles = obs.discovery.files.filter((f) => f.kind === 'UTF8_TEXT');

    const checkoutBrief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Corrigir validacao no checkout e atributo data-checkout-form',
      workspaceObservation: obs,
    });
    assert.equal(isFallbackOnlyEvidence(checkoutBrief.sourceEvidence), false);
    assert.ok(checkoutBrief.sourceEvidence.length <= 2);
    assert.ok(
      checkoutBrief.sourceEvidence.some((e) => e.path === 'src/web/checkout.html'),
      `Esperado src/web/checkout.html selecionado: ${JSON.stringify(checkoutBrief.sourceEvidence.map((e) => e.path))}`,
    );
    assert.ok(renderBriefMarkdown(checkoutBrief).includes('src/web/checkout.html'), 'candidato html listado'); assert.equal(renderBriefMarkdown(checkoutBrief).includes('```html\n'), false);

    const paletteBrief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar tokens de palette e classe color-palette',
      workspaceObservation: obs,
    });
    assert.equal(isFallbackOnlyEvidence(paletteBrief.sourceEvidence), false);
    assert.ok(
      paletteBrief.sourceEvidence.some((e) => e.path === 'src/web/palette.css'),
      `Esperado src/web/palette.css selecionado: ${JSON.stringify(paletteBrief.sourceEvidence.map((e) => e.path))}`,
    );
    assert.ok(renderBriefMarkdown(paletteBrief).includes('src/web/palette.css')); assert.equal(renderBriefMarkdown(paletteBrief).includes('```css\n'), false);

    const bareIntent = 'Revisar landing.htm e deploy.bash antes do release';
    const scope = resolveDiscoveryScope(textFiles, bareIntent, null, ['src']);
    assert.ok(scope.explicitFilePaths.includes('src/web/landing.htm'), `Esperado landing.htm em explicitFilePaths: ${JSON.stringify(scope.explicitFilePaths)}`);
    assert.ok(scope.explicitFilePaths.includes('src/scripts/deploy.bash'), `Esperado deploy.bash em explicitFilePaths: ${JSON.stringify(scope.explicitFilePaths)}`);

    const bareBrief = buildDemandBrief({ repositoryRoot: repo, intent: bareIntent, workspaceObservation: obs });
    assert.ok(bareBrief.sourceEvidence.some((e) => e.path === 'src/web/landing.htm'));
    assert.ok(bareBrief.sourceEvidence.some((e) => e.path === 'src/scripts/deploy.bash'));
    const bareMd = renderBriefMarkdown(bareBrief);
    assert.equal(bareMd.includes('```html\n'), false);
    assert.equal(bareMd.includes('```bash\n'), false);

    const batsBrief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar teste bats em src/scripts/deploy.bats',
      workspaceObservation: obs,
      explicitTargetPaths: ['src/scripts/deploy.bats'],
    });
    assert.ok(batsBrief.sourceEvidence.some((e) => e.path === 'src/scripts/deploy.bats'));
    assert.equal(renderBriefMarkdown(batsBrief).includes('```bash\n'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-7: Python enxuto FastAPI: rotas, modelo, metodos e regras paridade JS', () => {
  const good = [
    'from fastapi import FastAPI',
    'from pydantic import BaseModel',
    'app = FastAPI()',
    'class ItemIn(BaseModel):',
    '    nome: str',
    '    preco: float',
    'class Repo:',
    '    def buscar(self, item_id: int) -> str:',
    '        return "ok"',
    '@app.get("/items/{item_id}")',
    'async def ler_item(item_id: int) -> ItemIn:',
    '    return ItemIn(nome="a", preco=1.0)',
    '@app.post("/items")',
    'def criar_item(item: ItemIn) -> ItemIn:',
    '    return item',
  ].join('\n');
  const entry = analyzeFilesWithAstAdapters([{ path: 'app/main.py', text: good }]).byPath.get('app/main.py');
  assert.equal(entry.ok, true);
  const sigs = entry.symbols.map((s) => `${s.name} ${s.signature}`).join('\n');
  assert.match(sigs, /GET \/items\/\{item_id\} async def ler_item/);
  assert.match(sigs, /POST \/items def criar_item/);
  assert.match(sigs, /nome: str/);
  assert.match(sigs, /Repo\.buscar/);
  assert.deepEqual(entry.ruleViolations, []);

  const bad = [
    'from typing import Any',
    'def solto(x, cache=[]) -> Any:',
    '    print(x)',
    '    try:',
    '        return eval("1")',
    '    except:',
    '        pass',
    'def sem_retorno(x: int):',
    '    return x',
  ].join('\n');
  const badEntry = analyzeFilesWithAstAdapters([{ path: 'app/bad.py', text: bad }]).byPath.get('app/bad.py');
  const joined = badEntry.ruleViolations.join('\n');
  assert.match(joined, /except nu/);
  assert.match(joined, /except vazio/);
  assert.match(joined, /Any explicito/);
  assert.match(joined, /default mutavel/);
  assert.match(joined, /print\(\) proibido/);
  assert.match(joined, /eval\(\) proibido/);
  assert.match(joined, /sem anotacao de retorno/);
  assert.match(joined, /parametro 'x'.*sem anotacao/);
});

test('AC-8: Python profundidade TS: Protocol/TypedDict/Enum/TypeAlias, re-export, decorators e regras em metodos', () => {
  const code = [
    'from typing import Protocol, TypedDict, TypeAlias, cast',
    'import typing',
    'from enum import Enum',
    'from .mod import Widget as W, helper',
    "__all__ = ['W', 'helper', 'Repo', 'Cor', 'Payload', 'UserId', 'Alias']",
    'class Repo(Protocol):',
    '    def get(self, item_id: int) -> str: ...',
    'class Payload(TypedDict):',
    '    nome: str',
    'class Cor(Enum):',
    "    AZUL = 'a'",
    'UserId: TypeAlias = int',
    'Alias = dict[str, int]',
    'class Svc:',
    '    @property',
    "    def nome(self) -> str: return 'x'",
    '    def solto(self, x, *args, **kwargs): return x',
    'def f(x: typing.Any) -> int: return cast(int, x)',
    'from other import *',
    'def g(cache=list()) -> int: return 1',
  ].join('\n');
  const entry = analyzeFilesWithAstAdapters([{ path: 'pkg/__init__.py', text: code }]).byPath.get('pkg/__init__.py');
  assert.equal(entry.ok, true);
  const byName = new Map(entry.symbols.map((s) => [s.name, s]));
  assert.equal(byName.get('Repo')?.kind, 'INTERFACE');
  assert.equal(byName.get('Payload')?.kind, 'INTERFACE');
  assert.equal(byName.get('Cor')?.kind, 'ENUM');
  assert.equal(byName.get('UserId')?.kind, 'TYPE_ALIAS');
  assert.equal(byName.get('Alias')?.kind, 'TYPE_ALIAS');
  assert.equal(byName.get('W')?.exported, true);
  assert.match(byName.get('W')?.signature ?? '', /from \.mod import Widget as W/u);
  assert.equal(byName.has('Protocol'), false, 'import fora de __all__ nao e re-export');
  assert.match(byName.get('Svc.nome')?.signature ?? '', /@property/u);
  const joined = entry.ruleViolations.join('\n');
  assert.match(joined, /import curinga/u);
  assert.match(joined, /Svc\.solto.*sem anotacao de retorno/u);
  assert.match(joined, /parametro 'args'.*sem anotacao/u);
  assert.match(joined, /parametro 'kwargs'.*sem anotacao/u);
  assert.match(joined, /cast\(\) proibido/u);
  assert.match(joined, /Any explicito/u);
  assert.match(joined, /default mutavel em 'g'/u);
});

test('AC-9: typecheck Python default via mypy configurado, sem config vira aviso', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-py-typecheck-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, '.venv/bin'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'], lintCommand: null, testCommand: null,
    }));
    writeFileSync(resolve(repo, 'pkg/mod.py'), 'def base() -> int:\n    return 1\n');
    writeFileSync(resolve(repo, '.gitignore'), '.venv/\n');
    initGitRepo(repo, { initArgs: [], email: 'test@aegis.local', name: 'Aegis Test', add: ['.'], message: 'init', stdio: 'ignore' });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const allowPaths = ['pkg/mod.py'];

    const noCfg = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths: ['pkg/mod.py'] });
    assert.equal(noCfg.results.some((r) => r.name === 'python_typecheck'), false);
    assert.ok(noCfg.warnings.some((w) => w.includes('typecheck não configurado: Python')), JSON.stringify(noCfg.warnings));

    writeFileSync(resolve(repo, 'pyproject.toml'), '[tool.mypy]\nstrict = true\n');
    execFileSync('git', ['add', 'pyproject.toml'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'mypy config'], { cwd: repo });
    const fakeMypy = resolve(repo, '.venv/bin/mypy');
    writeFileSync(fakeMypy, `#!${process.execPath}\nconsole.error('pkg/mod.py:1: error: Incompatible return value type');\nprocess.exit(1);\n`);
    chmodSync(fakeMypy, 0o755);
    const failRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const failStage = failRes.results.find((r) => r.name === 'python_typecheck');
    assert.equal(failStage?.ok, false, JSON.stringify(failRes));
    assert.equal(failStage?.code, 'PYTHON_TYPECHECK_FAILED');
    assert.ok(failStage?.details.some((d) => d.includes('Incompatible return')), JSON.stringify(failStage));

    writeFileSync(fakeMypy, `#!${process.execPath}\nconsole.log('Success: no issues found');\n`);
    chmodSync(fakeMypy, 0o755);
    const passRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const passStage = passRes.results.find((r) => r.name === 'python_typecheck');
    assert.equal(passStage?.ok, true, JSON.stringify(passRes.results));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-10: python_rules roda fora do cwd do repo, bloqueia violacao/erro de sintaxe e trata delecao/escape', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-py-rules-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['pkg'], lintCommand: null, testCommand: null, typecheckCommand: null,
    }));
    writeFileSync(resolve(repo, 'pkg/mod.py'), 'def base() -> int:\n    return 1\n');
    initGitRepo(repo, { initArgs: [], email: 'test@aegis.local', name: 'Aegis Test', add: ['.'], message: 'init', stdio: 'ignore' });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const allowPaths = ['pkg/mod.py'];

    assert.notEqual(resolve(process.cwd()), resolve(repo), 'teste deve rodar fora do cwd do repo');

    // 1. Violacao real em arquivo alterado fora do cwd
    writeFileSync(
      resolve(repo, 'pkg/mod.py'),
      'def ruim(x: int):\n    try:\n        return x\n    except:\n        pass\n',
    );
    const badRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const badStage = badRes.results.find((r) => r.name === 'python_rules');
    assert.equal(badStage?.ok, false, JSON.stringify(badRes.results));
    assert.equal(badStage?.code, 'PYTHON_RULES_FAILED');
    const badDetails = (badStage?.details ?? []).join('\n');
    assert.match(badDetails, /except nu/u);
    assert.match(badDetails, /sem anotacao de retorno/u);

    // 2. Correcao valida passa
    writeFileSync(resolve(repo, 'pkg/mod.py'), 'def bom(x: int) -> int:\n    return x\n');
    const okRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const okStage = okRes.results.find((r) => r.name === 'python_rules');
    assert.equal(okStage?.ok, true, JSON.stringify(okRes.results));

    // 3. Erro de sintaxe Python falha fechado
    writeFileSync(resolve(repo, 'pkg/mod.py'), 'def broken(:\n    pass\n');
    const synRes = runProductCheck({ repositoryRoot: repo, contractPath, allowPaths });
    const synStage = synRes.results.find((r) => r.name === 'python_rules');
    assert.equal(synStage?.ok, false, JSON.stringify(synRes.results));
    assert.equal(synStage?.code, 'PYTHON_RULES_FAILED');
    assert.ok((synStage?.details ?? []).some((d) => d.includes('parsear AST Python')), JSON.stringify(synStage));

    // 4. Fronteiras diretas em runPythonRulesStage: delecao e escape de caminho
    const collectStage = (list, stage) => {
      list.push({
        name: stage.name,
        ok: stage.ok,
        code: stage.ok ? 'PASS' : stage.failCode,
        summary: stage.summary,
        fixHint: stage.fixHint,
        details: stage.details,
      });
    };

    const deletedResults = [];
    runPythonRulesStage({ repositoryRoot: repo, changedProductFiles: ['pkg/deleted.py'], results: deletedResults, pushStageResult: collectStage });
    assert.equal(deletedResults.length, 0);

    const escapeResults = [];
    runPythonRulesStage({ repositoryRoot: repo, changedProductFiles: ['../outside.py'], results: escapeResults, pushStageResult: collectStage });
    assert.equal(escapeResults.length, 1);
    assert.equal(escapeResults[0].ok, false);
    assert.equal(escapeResults[0].code, 'PYTHON_RULES_FAILED');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
