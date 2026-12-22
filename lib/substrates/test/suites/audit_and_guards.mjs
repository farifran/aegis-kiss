import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { loadArchitectureRules, updateFenceState } from '../../../lib/architecture_rules.mjs';
import { analyzeFilesWithAstAdapters, executableCodeExtensionPattern, isReservedJsTsExtension, jsTsExtensions, maxDocCommentLength, maxSignatureLength, probeAstAdapters } from '../../../lib/ast_adapters.mjs';
import { isPlainObject } from '../../../lib/canonical_json.mjs';
import { extractScenarioIds, verifyContractMarkdown, writeContractVerificationStamp } from '../../../lib/contract_verifier.mjs';
import * as dependencyGuardModule from '../../../lib/dependency_guard.mjs';
import { checkDependencyFreeze, hasPackageJsonDependencyChange, isDependencyFreezeRule, isDependencyManifestPath } from '../../../lib/dependency_guard.mjs';
import { formatIssueDemand, resolveIssueDemand } from '../../../lib/issue_intake.mjs';
import { formatProjectAuditSummary, readFreshScenarioTrace, runProductCheck, runProjectAudit, writeCheckPassStamp } from '../../../lib/product_checker.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics } from '../../../lib/project_onboarding.mjs';
import { buildSymbolsByPath, resolveDiscoverySourceRoots } from '../../../lib/source_evidence.mjs';
import { buildSanitizedEnv, codingAgentEnvVars } from '../../../lib/subprocess_env.mjs';
import { parseStructuredTestReportContent } from '../../../lib/test_report_parser.mjs';
import { isTsResolvablePath } from '../../../lib/ts_resolver.mjs';
import * as workspaceObserverModule from '../../../lib/workspace_observer.mjs';
import { maxIssueDemandBytes, observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { extractFileSymbols } from '../../../lib/workspace_skeleton.mjs';
import { humanEnvFor, initGitRepo, rootDir, runAegisCli } from '../_helpers.mjs';
test('AC-1: dedup extensões JS/TS com fonte única', () => {
  const expected = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
  assert.deepEqual([...jsTsExtensions], expected);
  for (const ext of expected) {
    assert.equal(isReservedJsTsExtension(ext), true, ext);
    assert.equal(isReservedJsTsExtension(ext.toUpperCase()), true, ext);
    assert.equal(isTsResolvablePath(`src/file${ext.toUpperCase()}`), true, ext);
  }
  for (const ext of ['.rs', '.py', '.json']) {
    assert.equal(isReservedJsTsExtension(ext), false, ext);
    assert.equal(isTsResolvablePath(`src/file${ext}`), false, ext);
  }
  assert.equal(isTsResolvablePath(42), false);
  assert.equal(isTsResolvablePath(null), false);
});

test('AC-2: dedup tetos de assinatura e doc comment com fonte única', () => {
  assert.equal(maxSignatureLength, 4096);
  assert.equal(maxDocCommentLength, 1024);
  const longParams = Array.from({ length: 400 }, (_, i) => `p${i}: string`).join(', ');
  const longSource = `${`/** ${'d'.repeat(2000)} */`}\nexport function longFn(${longParams}): void {}\n`;
  const [longSym] = extractFileSymbols('src/long.ts', longSource);
  assert.ok(longSym);
  assert.equal(longSym.signature.length, 4096);
  assert.equal(longSym.docComment.length, 1024);
  const [shortSym] = extractFileSymbols('src/short.ts', '/** curto */\nexport function shortFn(a: string): string { return a; }\n');
  assert.ok(shortSym);
  assert.equal(shortSym.docComment, '/** curto */');
  assert.ok(shortSym.signature.length < 4096);
  assert.ok(shortSym.signature.includes('shortFn'));
});

test('AC-3: dedup lista de agentes de codificação com fonte única', () => {
  const expected = [
    'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDECODE', 'CLAUDE_CODE',
    'CURSOR_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'AI_AGENT',
    'OPENCODE', 'GEMINI_CLI', 'CLINE_ACTIVE', 'WINDSURF_AGENT', 'AIDER_MODEL',
  ];
  assert.deepEqual([...codingAgentEnvVars], expected);
  assert.equal(Object.isFrozen(codingAgentEnvVars), true);
  const saved = new Map(expected.map((n) => [n, process.env[n]]));
  try {
    for (const n of expected) process.env[n] = '1';
    const clean = humanEnvFor(resolve(tmpdir(), 'aegis-ac3-env'));
    for (const n of expected) assert.equal(clean[n], undefined, n);
    assert.equal(clean.AEGIS_ROOT, resolve(tmpdir(), 'aegis-ac3-env'));
  } finally {
    for (const n of expected) {
      const prev = saved.get(n);
      if (prev === undefined) Reflect.deleteProperty(process.env, n);
      else process.env[n] = prev;
    }
  }
  const cliText = readFileSync(resolve(rootDir, 'lib/aegis_cli.mjs'), 'utf8');
  assert.equal(cliText.includes('ANTIGRAVITY_AGENT'), false);
});

test('AC-4: dedup indexador de símbolos por path com variante preservada', () => {
  const prodNamed = { path: 'src/a.ts', name: 'alpha', kind: 'FUNCTION', exported: true };
  const prodUnnamed = { path: 'src/a.ts', kind: 'FUNCTION', exported: true };
  const testNamed = { path: 'src/a.test.ts', name: 'beta', kind: 'FUNCTION', exported: true };
  const noPath = { name: 'ghost', kind: 'FUNCTION', exported: true };
  const skeleton = { symbols: [prodNamed, prodUnnamed, testNamed, noPath] };
  const plain = buildSymbolsByPath(skeleton);
  assert.deepEqual(plain.get('src/a.ts'), [prodNamed, prodUnnamed]);
  assert.deepEqual(plain.get('src/a.test.ts'), [testNamed]);
  assert.deepEqual(plain.get(undefined), [noPath]);
  assert.deepEqual(buildSymbolsByPath(skeleton.symbols), plain);
  const variant = buildSymbolsByPath(skeleton, { excludeIncompleteAndTestPaths: true });
  assert.deepEqual(variant.get('src/a.ts'), [prodNamed]);
  assert.equal(variant.has('src/a.test.ts'), false);
  assert.equal(variant.has(undefined), false);
  const suppressed = buildSymbolsByPath(
    { symbols: [{ path: 'src/b.ts', kind: 'FUNCTION', exported: true }, testNamed] },
    { excludeIncompleteAndTestPaths: true },
  );
  assert.equal(suppressed.size, 0);
  const onlyTests = buildSymbolsByPath(
    { symbols: [testNamed, { path: 'src/b.test.ts', name: 'gamma', kind: 'FUNCTION', exported: true }] },
    { excludeIncompleteAndTestPaths: true },
  );
  assert.deepEqual(onlyTests.get('src/a.test.ts'), [testNamed]);
  assert.equal(onlyTests.has('src/b.test.ts'), true);
  assert.equal(buildSymbolsByPath(null).size, 0);
});

test('AC-5: dedup resolução de raízes de fonte única', () => {
  assert.deepEqual(resolveDiscoverySourceRoots({ sourceRoots: ['src', 'lib'] }), ['src', 'lib']);
  assert.deepEqual(resolveDiscoverySourceRoots({ sourceRoot: 'src, app' }), ['src', ' app']);
  assert.deepEqual(resolveDiscoverySourceRoots({}), ['src']);
  assert.deepEqual(resolveDiscoverySourceRoots({ sourceRoots: [] }), []);
  assert.deepEqual(resolveDiscoverySourceRoots({ sourceRoots: '', sourceRoot: 'lib' }), ['lib']);
});

test('AC-6: dedup fence Markdown com fonte única', () => {
  const opened = updateFenceState('~~~~', null);
  assert.deepEqual(opened, { matched: true, activeFence: { marker: '~', length: 4 } });
  const inner = updateFenceState('```js', opened.activeFence);
  assert.equal(inner.matched, true);
  assert.deepEqual(inner.activeFence, { marker: '~', length: 4 });
  const shorter = updateFenceState('~~~', inner.activeFence);
  assert.equal(shorter.matched, true);
  assert.deepEqual(shorter.activeFence, { marker: '~', length: 4 });
  const common = updateFenceState('linha comum', shorter.activeFence);
  assert.equal(common.matched, false);
  assert.deepEqual(common.activeFence, { marker: '~', length: 4 });
  assert.deepEqual(updateFenceState('~~~~', common.activeFence), { matched: true, activeFence: null });
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-ac6-dedup-'));
  try {
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'src/a.ts'), 'export const a = 1;\n');
    const contractPath = resolve(dir, 'contract.md');
    writeFileSync(contractPath, [
      '# Contrato AC-6 fence',
      '## Escopo',
      '- Validar fence.',
      '## Arquivos',
      '- `src/a.ts`',
      '```md',
      '## Casos de prova',
      '- **AC-99:** fake',
      '```',
      '## Casos de prova',
      '- **AC-1:**\n  - Dado: a\n  - Quando: b\n  - Então: c',
      '- **AC-2:**\n  - Dado: d\n  - Quando: e\n  - Então: f',
    ].join('\n') + '\n');
    const res = verifyContractMarkdown({ repositoryRoot: dir, contractPath });
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.deepEqual(extractScenarioIds(readFileSync(contractPath, 'utf8')), ['AC-1', 'AC-2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function findRequiredStage(res, name) {
  const stage = res.results.find((r) => r.name === name);
  return stage ?? { code: null, fixHint: undefined, details: [] };
}

test('AC-7: dedup resultados de etapa montados pela factory local', () => {
  const stageKeys = ['name', 'ok', 'code', 'summary', 'fixHint', 'details'];
  const dirs = [];
  const makeRepo = (config) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'aegis-ac7-dedup-'));
    dirs.push(dir);
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'], testCommand: null, ...config }));
    writeFileSync(resolve(dir, 'src/a.ts'), 'export const a = 1;\n');
    return dir;
  };
  const runAndCheckKeys = (dir) => {
    const res = runProductCheck({ repositoryRoot: dir, contractPath: resolve(dir, '.harness/runtime/contract.md'), skipDiff: true });
    for (const r of res.results) assert.deepEqual(Object.keys(r), stageKeys, r.name);
    return res;
  };
  try {
    const okStage = findRequiredStage(runAndCheckKeys(makeRepo({ typecheckCommand: ['node', '-e', 'process.exit(0)'], lintCommand: null })), 'typecheck');
    assert.equal(okStage.code, 'PASS');
    assert.equal(okStage.fixHint, null);
    const missingStage = findRequiredStage(runAndCheckKeys(makeRepo({ lintCommand: null })), 'typecheck');
    assert.equal(missingStage.code, 'TYPECHECK_CONFIG_MISSING');
    assert.ok(missingStage.details.length > 0);
    const lintFail = ['node', '-e', 'console.error("lint boom"); process.exit(1)'];
    const lintStage = findRequiredStage(runAndCheckKeys(makeRepo({ typecheckCommand: null, lintCommand: lintFail })), 'eslint');
    assert.equal(lintStage.code, 'LINT_FAILED');
    assert.ok(lintStage.details.length > 0);
    const extraFail = ['node', '-e', 'console.error("extra boom"); process.exit(1)'];
    const extraStage = findRequiredStage(runAndCheckKeys(makeRepo({ typecheckCommand: null, lintCommand: null, extraChecks: [{ name: 'guardrail:dedup-ac7', command: extraFail }] })), 'guardrail:dedup-ac7');
    assert.equal(extraStage.code, 'EXTRA_CHECK_FAILED');
    assert.ok(extraStage.details.length > 0);
    const staticDir = makeRepo({ typecheckCommand: null, lintCommand: null });
    const fakeGhToken = `${'ghp'}_1234567890abcdefghijklmnop123456`;
    writeFileSync(resolve(staticDir, 'src/secret_bad.ts'), `export const TOKEN = '${fakeGhToken}';\n`);
    const staticStage = findRequiredStage(runAndCheckKeys(staticDir), 'static_checks');
    assert.equal(staticStage.code, 'STATIC_CHECK_FAILED');
    assert.ok(staticStage.details.length > 0);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-8: dedup inicialização git nos testes pelo helper local', () => {
  const dirs = [];
  const mk = () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'aegis-ac8-dedup-'));
    dirs.push(dir);
    return dir;
  };
  const gitOut = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  try {
    const defDir = mk();
    writeFileSync(resolve(defDir, 'a.txt'), 'oi\n');
    initGitRepo(defDir, { email: 'padrao@aegis.local', name: 'Padrao Teste', add: ['.'], message: 'init padrao' });
    assert.equal(gitOut(defDir, ['config', 'user.email']), 'padrao@aegis.local');
    assert.equal(gitOut(defDir, ['config', 'user.name']), 'Padrao Teste');
    assert.equal(gitOut(defDir, ['status', '--porcelain']), '');
    const mainDir = mk();
    writeFileSync(resolve(mainDir, 'a.txt'), 'oi\n');
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Env Autor', GIT_AUTHOR_EMAIL: 'env@aegis.local',
      GIT_COMMITTER_NAME: 'Env Autor', GIT_COMMITTER_EMAIL: 'env@aegis.local',
    };
    initGitRepo(mainDir, { initArgs: ['-b', 'main'], email: null, name: null, add: ['.'], message: 'init main', env });
    assert.equal(gitOut(mainDir, ['branch', '--show-current']), 'main');
    assert.equal(gitOut(mainDir, ['log', '-1', '--format=%ae']), 'env@aegis.local');
    assert.throws(() => gitOut(mainDir, ['config', '--local', 'user.email']));
    assert.throws(() => gitOut(mainDir, ['config', '--local', 'user.name']));
    assert.equal(gitOut(mainDir, ['status', '--porcelain']), '');
    const stdioDir = mk();
    writeFileSync(resolve(stdioDir, 'a.txt'), 'oi\n');
    initGitRepo(stdioDir, { initArgs: [], stdio: 'ignore', email: 'stdio@aegis.local', name: 'Stdio', add: ['.'], message: 'init stdio' });
    assert.equal(gitOut(stdioDir, ['status', '--porcelain']), '');
    assert.ok(gitOut(stdioDir, ['rev-parse', 'HEAD']).length > 0);
    const noAddDir = mk();
    writeFileSync(resolve(noAddDir, 'untracked.txt'), 'oi\n');
    initGitRepo(noAddDir, { add: null, email: 'semadd@aegis.local', name: 'Sem Add' });
    assert.equal(gitOut(noAddDir, ['config', 'user.email']), 'semadd@aegis.local');
    assert.throws(() => gitOut(noAddDir, ['rev-parse', '--verify', 'HEAD']));
    assert.ok(gitOut(noAddDir, ['status', '--porcelain']).includes('untracked.txt'));
    const initOnlyDir = mk();
    initGitRepo(initOnlyDir, { add: null, email: null, name: null });
    assert.throws(() => gitOut(initOnlyDir, ['rev-parse', '--verify', 'HEAD']));
    assert.throws(() => gitOut(initOnlyDir, ['config', '--local', 'user.email']));
    assert.equal(existsSync(resolve(initOnlyDir, '.git')), true);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1: dedup micro predicado de objeto com fonte única', () => {
  class Widget { constructor() { this.ready = true; } }
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(new Widget()), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject('x'), false);
  assert.equal(isPlainObject(42), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject(() => {}), false);
  const env = buildSanitizedEnv('overrides-string', { baseEnv: { PATH: '/usr/bin', HOME: '/home/tester' } });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/tester' });
  const astText = readFileSync(resolve(rootDir, 'lib/lib/ast_adapters.mjs'), 'utf8');
  const envText = readFileSync(resolve(rootDir, 'lib/lib/subprocess_env.mjs'), 'utf8');
  assert.equal(astText.includes('function isPlainObject'), false);
  assert.equal(envText.includes('function isPlainObject'), false);
  assert.equal(envText.includes('isRecordObject'), false);
});

test('AC-2: dedup micro skipXmlSpecial em tabela', () => {
  const normalizePath = (p) => String(p ?? '');
  const xmlValid = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!-- comentario > com maior -->',
    '<!DOCTYPE testsuite>',
    '<testsuite name="x" tests="1">',
    '<![CDATA[nota > crua <b>]]>',
    '  <testcase classname="tests.test_calc" file="tests/test_calc.py" name="test_ok"/>',
    '</testsuite>',
  ].join('\n');
  assert.deepEqual(parseStructuredTestReportContent(xmlValid, { normalizePath }), [
    { file: 'tests/test_calc.py', title: 'test_ok', status: 'passed' },
  ]);
  const unclosedComment = '<!-- truncado >\n<testsuite name="x" tests="1"><testcase file="tests/test_calc.py" name="test_ok"/></testsuite>';
  assert.equal(parseStructuredTestReportContent(unclosedComment, { normalizePath }), null);
  const unclosedCdata = '<testsuite name="x" tests="1"><![CDATA[ truncado >\n<testcase file="tests/test_calc.py" name="test_ok"/></testsuite>';
  assert.equal(parseStructuredTestReportContent(unclosedCdata, { normalizePath }), null);
});

test('AC-3: dedup micro regex de extensão executável com fonte única', () => {
  for (const ext of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs']) {
    assert.equal(executableCodeExtensionPattern.test(`src/a.${ext}`), true, ext);
  }
  for (const p of ['src/a.pyi', 'src/a.json', 'src/a.md', 'src/a.TS', 'src/a.Py']) {
    assert.equal(executableCodeExtensionPattern.test(p), false, p);
  }
  const verifierText = readFileSync(resolve(rootDir, 'lib/lib/contract_verifier.mjs'), 'utf8');
  const onboardingText = readFileSync(resolve(rootDir, 'lib/lib/project_onboarding.mjs'), 'utf8');
  assert.equal(verifierText.includes('const executableCodeExtPattern'), false);
  assert.equal(onboardingText.includes('const codeExtRe'), false);
  assert.equal(verifierText.includes('executableCodeExtensionPattern'), true);
  assert.equal(onboardingText.includes('executableCodeExtensionPattern'), true);
});

test('AC-4: dedup micro sondagem repo/projeto via classname', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-ac4-dedup-'));
  try {
    mkdirSync(resolve(repo, 'pkg'), { recursive: true });
    mkdirSync(resolve(repo, 'tests'), { recursive: true });
    mkdirSync(resolve(repo, 'bin'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b\n');
    writeFileSync(resolve(repo, 'tests/test_calc.py'), 'def test_base():\n    assert 1 == 1\n');
    writeFileSync(resolve(repo, 'bin/gen.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "import { resolve } from 'node:path';",
      'const lines = [',
      "  '<?xml version=\"1.0\"?>',",
      "  '<testsuite name=\"pytest\" tests=\"2\">',",
      "  '  <testcase classname=\"test_calc.TestSuite\" name=\"test_ac_1_soma\"/>',",
      "  '  <testcase classname=\"test_calc.TestSuite\" name=\"test_ac_2_limite\"/>',",
      "  '</testsuite>',",
      '];',
      "writeFileSync(resolve(import.meta.dirname, '..', '.harness/runtime/test-report.xml'), lines.join(String.fromCharCode(10)));",
      '',
    ].join('\n'));
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      projectRoot: 'tests',
      sourceRoots: ['pkg', 'tests'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: ['node', '../bin/gen.mjs'],
      testReportFile: '.harness/runtime/test-report.xml',
    }, null, 2));
    initGitRepo(repo, { email: 'test@aegis.local', name: 'Aegis Test', add: ['.'], message: 'init', stdio: 'ignore' });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const contractText = [
      '# Contrato micro N6',
      '## Escopo',
      '- Ajustar soma.',
      '## Arquivos',
      '- `pkg/calc.py`',
      '- `tests/test_calc.py`',
      '## Casos de prova',
      '- AC-1:',
      '  - Dado: entrada válida',
      '  - Quando: chama add',
      '  - Então: retorna a soma',
      '- AC-2:',
      '  - Dado: entrada zero',
      '  - Quando: chama add',
      '  - Então: retorna o valor',
    ].join('\n') + '\n';
    writeFileSync(contractPath, contractText);
    const verified = verifyContractMarkdown({ repositoryRoot: repo, contractPath, sourceRoots: ['pkg', 'tests'] });
    assert.equal(verified.ok, true, JSON.stringify(verified.errors));
    await writeContractVerificationStamp({
      stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
      contractText,
      sourceRoots: ['pkg', 'tests'],
      authorizedPaths: verified.authorizedPaths,
      baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    });
    writeFileSync(resolve(repo, 'pkg/calc.py'), 'def add(a: int, b: int) -> int:\n    return a + b + 0\n');
    writeFileSync(resolve(repo, 'tests/test_calc.py'), [
      'def test_ac_1_soma():',
      '    assert 2 + 3 == 5',
      'def test_ac_2_limite():',
      '    assert 2 + 0 == 2',
    ].join('\n') + '\n');
    const res = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(res.results.find((r) => r.name === 'product_tests')?.code, 'PASS', JSON.stringify(res.results));
    assert.equal(res.ok, true, JSON.stringify(res.results));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-1: links locais do README resolvem', () => {
  const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf8');
  const broken = [...readme.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)]
    .map((match) => match[1].split('#')[0])
    .filter((target) => target && !/^(?:https?:\/\/|mailto:)/iu.test(target))
    .filter((target) => !existsSync(resolve(rootDir, target)));
  assert.deepEqual(broken, []);
});

test('AC-2: layout e benchmarks apagados não retornam', () => {
  const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf8');
  const stale = [
    'scripts/lib/',
    'scripts/aegis_cli.mjs',
    'benchmarks/discovery/adversarial.mjs',
    'benchmarks/discovery/run.mjs',
    'benchmarks/discovery/complex.mjs',
    'aegis:bench:discovery',
    'aegis:bench:complex',
    'src/askesis',
  ];
  assert.deepEqual(stale.filter((token) => readme.includes(token)), []);
  assert.equal(existsSync(resolve(rootDir, 'lib/aegis_cli.mjs')), true);
});

test('AC-3: preços e modelos datados não retornam', () => {
  const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf8');
  const stale = [
    '2026-12-06',
    'Gemini 4 Neon',
    'Muse Ember 1.0',
    'GPT-6 Luna',
    'DeepSeek V4.1 Flash',
    'GLM-5.3-Flash',
    '$3,00 /',
  ];
  assert.deepEqual(stale.filter((token) => readme.includes(token)), []);
  const pkg = JSON.parse(readFileSync(resolve(rootDir, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.scripts['aegis:bench:holdout'], 'string');
  assert.equal(readme.includes('aegis:bench:holdout'), true);
});


test('AC-1: rastreabilidade AC-teste-resultado vive no last-check fresco e some se stale', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-trace-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'trace-fixture', type: 'module' }));
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'], typecheckCommand: null, lintCommand: null }));
    writeFileSync(resolve(repo, 'src/calc.js'), 'export const inc = (x) => x + 1;\n');
    writeFileSync(resolve(repo, 'src/calc.test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { inc } from './calc.js';\ntest('AC-1: soma', () => assert.equal(inc(1), 2));\ntest('AC-2: zero', () => assert.equal(inc(0), 1));\n");
    initGitRepo(repo, { stdio: 'ignore' });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const contractText = ['## Escopo','- inc','## Arquivos','- `src/calc.js`','- `src/calc.test.js`','## Casos de prova','### AC-1: soma','- Dado: 1','- Quando: inc','- Então: 2','### AC-2: zero','- Dado: 0','- Quando: inc','- Então: 1'].join('\n') + '\n';
    writeFileSync(contractPath, contractText);
    const verifiedPath = resolve(repo, '.harness/runtime/contract-verified.json');
    await writeContractVerificationStamp({ stampPath: verifiedPath, contractText, sourceRoots: ['src'], authorizedPaths: ['src/calc.js', 'src/calc.test.js'], baseCommitSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), repositoryRoot: repo });
    writeFileSync(resolve(repo, 'src/calc.js'), 'export const inc = (x) => x + 1; // v2\n');
    writeFileSync(resolve(repo, 'src/calc.test.js'), readFileSync(resolve(repo, 'src/calc.test.js'), 'utf8') + '// v2\n');
    const report = runProductCheck({ repositoryRoot: repo, contractPath });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    assert.deepEqual(report.scenarioTrace, [
      { id: 'AC-1', status: 'passed', file: 'src/calc.test.js', title: 'AC-1: soma' },
      { id: 'AC-2', status: 'passed', file: 'src/calc.test.js', title: 'AC-2: zero' },
    ]);
    const stampPath = resolve(repo, '.harness/runtime/last-check.json');
    await writeCheckPassStamp({ repositoryRoot: repo, contractPath, contractVerifiedPath: verifiedPath, stampPath, scenarioTrace: report.scenarioTrace });
    const args = { repositoryRoot: repo, contractPath, contractVerifiedPath: verifiedPath, stampPath };
    assert.deepEqual(readFreshScenarioTrace(args), report.scenarioTrace);
    writeFileSync(resolve(repo, 'src/calc.js'), 'export const inc = (x) => x + 2;\n');
    assert.equal(readFreshScenarioTrace(args), null);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});


test('AC-1 lint core: eqeqeq, throw literal e eval implícito bloqueados também fora de lib/', () => {
  const lint = (filename, code) => spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['--stdin', '--stdin-filename', filename], { cwd: rootDir, input: code, encoding: 'utf8' });
  const core = lint('lib/x.mjs', "export function f(a, b) { if (a == b) throw 'x'; setTimeout('evil()', 1); }\n");
  assert.equal(core.status, 1, core.stdout);
  for (const rule of ['eqeqeq', 'no-throw-literal', 'no-implied-eval']) assert.ok(core.stdout.includes(rule), core.stdout);
  const hook = lint('.agents/x.mjs', "export const x = eval('1');\n");
  assert.equal(hook.status, 1, hook.stdout);
  assert.ok(hook.stdout.includes('no-eval'), hook.stdout);
});

test('check --allow aceita espaço, vírgula e repetição sem engolir flags; --help mostra uso', () => {
  const cli = resolve(rootDir, 'lib/aegis_cli.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: rootDir, encoding: 'utf8', env: humanEnvFor(rootDir) });
  for (const helpArgs of [['check', '--help'], ['check', '-h'], ['--help']]) {
    const help = run(helpArgs);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('--allow src/a.ts src/b.ts'), help.stdout);
  }
  // Caminhos inválidos fora da fronteira: o parse deve coletar os dois e o check
  // deve nomeá-los, provando a sintaxe sem rodar a suíte do produto.
  for (const allowArgs of [
    ['--allow', 'fora/a.ts', 'fora/b.ts'],
    ['--allow', 'fora/a.ts,fora/b.ts'],
    ['--allow', 'fora/a.ts', '--allow', 'fora/b.ts'],
  ]) {
    const res = run(['check', ...allowArgs, '--json']);
    const out = `${res.stdout}\n${res.stderr}`;
    assert.equal(out.includes('unknown_argument'), false, out);
    assert.ok(out.includes('fora/a.ts') && out.includes('fora/b.ts'), out);
  }
});

function createAuditCliFixture(prefix, { includeEslintConfig = true } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  const items = includeEslintConfig ? ['aegis', 'lib', 'eslint.config.js'] : ['aegis', 'lib'];
  for (const item of items) cpSync(resolve(rootDir, item), resolve(repo, item), { recursive: true });
  symlinkSync(resolve(rootDir, 'node_modules'), resolve(repo, 'node_modules'));
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'audit-fixture', type: 'module' }));
  return repo;
}

test('AC-1: init --yes executa auditoria somente-leitura e nao bloqueia por divida legada', () => {
  const repo = createAuditCliFixture('aegis-audit-ac1-');
  try {
    const fakeSecret = `${'sk-'}${'1234567890abcdefghij1234'}`;
    const originalSrc = `export function legacy(a, b) {\n  const token = '${fakeSecret}';\n  if (a == b) return Date.now() + token.length;\n  return 0;\n}\n`;
    writeFileSync(resolve(repo, 'src/legacy.js'), originalSrc);
    const env = humanEnvFor(repo);

    const jsonOut = JSON.parse(execFileSync('bash', ['./aegis', 'init', '--yes', '--json'], { cwd: repo, env, encoding: 'utf8' }));
    assert.equal(jsonOut.ok, true);
    assert.equal(jsonOut.dryRun, false);
    assert.equal(existsSync(resolve(repo, '.harness/config/project.json')), true);
    assert.equal(jsonOut.audit.staticChecks.ok, false);
    assert.ok(jsonOut.audit.staticChecks.violations.some((v) => v.includes('hardcoded_secret') && v.includes('src/legacy.js')));
    assert.equal(jsonOut.audit.eslint.status, 'ok');
    assert.equal(jsonOut.audit.summary.filesAnalyzed, 1);
    assert.ok(jsonOut.audit.summary.errors >= 2);
    assert.equal(jsonOut.audit.summary.staticViolations, 1);
    assert.ok(jsonOut.audit.eslint.byRule.some((r) => r.ruleId === 'no-restricted-syntax' && r.errors >= 1));
    assert.ok(jsonOut.audit.eslint.byRule.some((r) => r.ruleId === 'eqeqeq' && r.errors >= 1));
    assert.deepEqual(jsonOut.audit.eslint.byFile, [
      { file: 'src/legacy.js', errors: jsonOut.audit.summary.errors, warnings: jsonOut.audit.summary.warnings },
    ]);
    assert.equal(readFileSync(resolve(repo, 'src/legacy.js'), 'utf8'), originalSrc);

    const textOut = execFileSync('bash', ['./aegis', 'init', '--yes'], { cwd: repo, env, encoding: 'utf8' });
    assert.ok(textOut.includes('[AEGIS][INIT] OK'));
    assert.ok(textOut.includes('[AEGIS][AUDIT]'));
    assert.ok(textOut.includes('Top regras:'));
    assert.ok(textOut.includes('Top arquivos:'));
    assert.ok(textOut.includes('static_checks: hardcoded_secret'));
    assert.equal(readFileSync(resolve(repo, 'src/legacy.js'), 'utf8'), originalSrc);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: init --dry-run, init sem --yes e init --yes --no-audit nao executam auditoria', () => {
  const repo = createAuditCliFixture('aegis-audit-ac2-');
  try {
    writeFileSync(resolve(repo, 'src/legacy.js'), 'export const now = () => Date.now();\n');
    const env = humanEnvFor(repo);

    const dryOut = JSON.parse(execFileSync('bash', ['./aegis', 'init', '--dry-run', '--json'], { cwd: repo, env, encoding: 'utf8' }));
    assert.equal(dryOut.ok, true);
    assert.equal(dryOut.dryRun, true);
    assert.equal('audit' in dryOut, false);

    const confirmRes = spawnSync('bash', ['./aegis', 'init', '--json'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(confirmRes.status, 1);
    const confirmOut = JSON.parse(confirmRes.stdout);
    assert.equal(confirmOut.ok, false);
    assert.equal(confirmOut.reason, 'confirmation_required');
    assert.equal('audit' in confirmOut, false);

    const noAuditOut = JSON.parse(execFileSync('bash', ['./aegis', 'init', '--yes', '--no-audit', '--json'], { cwd: repo, env, encoding: 'utf8' }));
    assert.equal(noAuditOut.ok, true);
    assert.equal(noAuditOut.audit, null);
    assert.equal(existsSync(resolve(repo, '.harness/config/project.json')), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: status --audit reexecuta de forma deterministica, status preserva saida e flag invalida falha fechado', () => {
  const repo = createAuditCliFixture('aegis-audit-ac3-');
  try {
    writeFileSync(resolve(repo, 'src/b.js'), 'export function b(x, y) { if (x == y) return Date.now(); return 0; }\n');
    writeFileSync(resolve(repo, 'src/a.js'), 'export function a() { return Date.now(); }\n');
    writeFileSync(resolve(repo, 'src/c.js'), 'export function c() { return Date.now(); }\n');
    const env = humanEnvFor(repo);

    execFileSync('bash', ['./aegis', 'init', '--yes', '--no-audit', '--json'], { cwd: repo, env, encoding: 'utf8' });

    const plainStatus = JSON.parse(execFileSync('bash', ['./aegis', 'status'], { cwd: repo, env, encoding: 'utf8' }));
    assert.equal('audit' in plainStatus, false);

    const auditStatus1 = JSON.parse(execFileSync('bash', ['./aegis', 'status', '--audit'], { cwd: repo, env, encoding: 'utf8' }));
    const auditStatus2 = JSON.parse(execFileSync('bash', ['./aegis', 'status', '--audit'], { cwd: repo, env, encoding: 'utf8' }));
    assert.equal(auditStatus1.audit.eslint.status, 'ok');
    assert.equal(auditStatus1.audit.summary.filesAnalyzed, 3);
    assert.deepEqual(auditStatus1.audit, auditStatus2.audit);
    assert.deepEqual(auditStatus1.audit.eslint.byFile.map((f) => f.file), ['src/b.js', 'src/a.js', 'src/c.js']);

    const badFlagRes = spawnSync('bash', ['./aegis', 'status', '--flag-invalida'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(badFlagRes.status, 1);
    assert.ok(badFlagRes.stderr.includes('unknown_flag:--flag-invalida'), badFlagRes.stderr);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: fronteiras de dominio (raiz ausente, nao-JS/TS, sem config universal e eslint degradado)', () => {
  const pyRepo = createAuditCliFixture('aegis-audit-ac4-py-', { includeEslintConfig: false });
  const jsRepo = createAuditCliFixture('aegis-audit-ac4-js-', { includeEslintConfig: true });
  try {
    const fakeSecret = `${'sk-'}${'abcdefghij1234567890klmn'}`;
    writeFileSync(resolve(pyRepo, 'src/worker.py'), `API_KEY = "${fakeSecret}"\n`);

    const missingRootAudit = runProjectAudit({ repositoryRoot: pyRepo, sourceRoots: ['inexistente'] });
    assert.deepEqual(missingRootAudit.sourceRoots, []);
    assert.equal(missingRootAudit.staticChecks.ok, true);
    assert.equal(missingRootAudit.eslint.status, 'skipped');
    assert.equal(missingRootAudit.eslint.reason, 'no_existing_source_roots');
    assert.deepEqual(missingRootAudit.summary, { filesAnalyzed: 0, errors: 0, warnings: 0, staticViolations: 0 });

    const pyOnlyAudit = runProjectAudit({ repositoryRoot: pyRepo, sourceRoots: ['src'] });
    assert.equal(pyOnlyAudit.staticChecks.ok, false);
    assert.ok(pyOnlyAudit.staticChecks.violations.some((v) => v.includes('hardcoded_secret') && v.includes('src/worker.py')));
    assert.equal(pyOnlyAudit.eslint.status, 'skipped');
    assert.equal(pyOnlyAudit.eslint.reason, 'no_lintable_files');
    assert.equal(pyOnlyAudit.summary.staticViolations, 1);
    assert.equal(pyOnlyAudit.summary.errors, 0);

    writeFileSync(resolve(pyRepo, 'src/only.js'), 'export const x = 1;\n');
    const envPy = humanEnvFor(pyRepo);
    execFileSync('bash', ['./aegis', 'init', '--yes', '--no-audit', '--json'], { cwd: pyRepo, env: envPy, encoding: 'utf8' });
    const noConfigStatus = JSON.parse(execFileSync('bash', ['./aegis', 'status', '--audit'], { cwd: pyRepo, env: envPy, encoding: 'utf8' }));
    assert.equal(noConfigStatus.audit.eslint.status, 'skipped');
    assert.equal(noConfigStatus.audit.eslint.reason, 'no_universal_eslint_config');

    writeFileSync(resolve(jsRepo, 'src/app.js'), 'export const v = 1;\n');
    const degradedAudit = runProjectAudit({
      repositoryRoot: jsRepo,
      sourceRoots: ['src'],
      eslintCommand: resolve(jsRepo, 'bin/nao-existe-eslint'),
    });
    assert.equal(degradedAudit.eslint.status, 'degraded');
    assert.equal(degradedAudit.eslint.code, 'AUDIT_ESLINT_UNAVAILABLE');
    assert.ok(typeof degradedAudit.eslint.reason === 'string' && degradedAudit.eslint.reason.length > 0);
    assert.ok(typeof degradedAudit.eslint.fixHint === 'string' && degradedAudit.eslint.fixHint.length > 0);
    for (const value of Object.values(degradedAudit.summary)) {
      assert.equal(Number.isInteger(value) && Number.isFinite(value) && value >= 0, true);
    }

    assert.deepEqual(formatProjectAuditSummary(null), []);
    const formattedDegraded = formatProjectAuditSummary(degradedAudit, { maxItems: Number.NaN });
    assert.ok(formattedDegraded.some((l) => l.includes('eslint: degraded')));
    assert.ok(formattedDegraded.some((l) => l.includes('AUDIT_ESLINT_UNAVAILABLE')));
  } finally {
    rmSync(pyRepo, { recursive: true, force: true });
    rmSync(jsRepo, { recursive: true, force: true });
  }
});

test('AC-1: DEPENDENCY-FREEZE semântico em package.json via runProductCheck', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-dep-freeze-ac1-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
      sourceRoots: ['.'],
      protectedPaths: ['.harness/'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: null,
    }, null, 2)}\n`);
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), [
      '# Arquitetura',
      '- `DEPENDENCY-FREEZE` [hard]: Não adicionar, remover ou trocar dependências sem exceção humana explícita.',
      '',
    ].join('\n'));
    const basePkg = { name: 'dep-fixture', version: '0.1.0', scripts: { build: 'echo ok' }, dependencies: { zod: '3.23.0' } };
    writeFileSync(resolve(repo, 'package.json'), `${JSON.stringify(basePkg, null, 2)}\n`);
    writeFileSync(resolve(repo, 'src/app.js'), 'export const v = 1;\n');
    initGitRepo(repo, { initArgs: ['-b', 'main'], add: ['.'], message: 'chore: base' });

    // (a) Edição apenas em scripts/version passa sem --allow-outside
    writeFileSync(resolve(repo, 'package.json'), `${JSON.stringify({
      ...basePkg,
      version: '0.2.0',
      scripts: { build: 'echo ok', lint: 'echo lint' },
    }, null, 2)}\n`);
    const scriptsOnly = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['package.json'],
    });
    const scriptsGuard = scriptsOnly.results.find((r) => r.name === 'dependency_guard');
    assert.ok(scriptsGuard && scriptsGuard.ok === true, `Expected scripts-only edit to pass: ${JSON.stringify(scriptsOnly.results)}`);

    // (b) Edição em dependencies sem --allow-outside falha com DEPENDENCY_FREEZE_VIOLATION
    writeFileSync(resolve(repo, 'package.json'), `${JSON.stringify({
      ...basePkg,
      dependencies: { zod: '3.23.0', lodash: '4.17.21' },
    }, null, 2)}\n`);
    const depChanged = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['package.json'],
    });
    const depGuardFail = depChanged.results.find((r) => r.name === 'dependency_guard');
    assert.ok(depGuardFail && depGuardFail.ok === false && depGuardFail.code === 'DEPENDENCY_FREEZE_VIOLATION', JSON.stringify(depChanged.results));

    // (c) Mesma alteração com --allow-outside package.json passa
    const depAllowed = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['package.json'],
      allowOutsidePaths: ['package.json'],
    });
    const depGuardAllowed = depAllowed.results.find((r) => r.name === 'dependency_guard');
    assert.ok(depGuardAllowed && depGuardAllowed.ok === true, JSON.stringify(depAllowed.results));

    // (d) JSON inválido em package.json falha fail-closed
    writeFileSync(resolve(repo, 'package.json'), '{ "name": "broken",\n');
    const invalidJsonRes = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['package.json'],
    });
    const invalidGuard = invalidJsonRes.results.find((r) => r.name === 'dependency_guard');
    assert.ok(invalidGuard && invalidGuard.ok === false && invalidGuard.code === 'DEPENDENCY_FREEZE_VIOLATION', JSON.stringify(invalidJsonRes.results));
    assert.ok(invalidGuard.details.some((d) => d.includes('JSON inválido')), JSON.stringify(invalidGuard.details));

    // (e) Sem regra DEPENDENCY-FREEZE o estágio dependency_guard não é emitido
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), '# Arquitetura\n- `OTHER-RULE` [hard]: Sem freeze.\n');
    const noRuleRes = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['package.json'],
    });
    assert.equal(noRuleRes.results.some((r) => r.name === 'dependency_guard'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: DEPENDENCY-FREEZE em manifestos não-JSON, fixtures, isScopeIgnoredPath e fronteiras', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-dep-freeze-ac2-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, 'tests/fixtures/sample'), { recursive: true });
    mkdirSync(resolve(repo, 'dist'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
      sourceRoots: ['.'],
      protectedPaths: ['.harness/'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: null,
    }, null, 2)}\n`);
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), '- `DEPENDENCY-FREEZE` [hard]: Dependências congeladas.\n');
    writeFileSync(resolve(repo, 'pyproject.toml'), '[project]\nname = "demo"\n');
    writeFileSync(resolve(repo, 'requirements-dev.txt'), 'pytest==8.0.0\n');
    writeFileSync(resolve(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
    writeFileSync(resolve(repo, 'tests/fixtures/sample/package.json'), '{"name":"fx"}\n');
    initGitRepo(repo, { initArgs: ['-b', 'main'], add: ['.'], message: 'chore: base' });

    // Fixtures e caminhos em isScopeIgnoredPath (dist/package.json) não disparam falso positivo
    writeFileSync(resolve(repo, 'tests/fixtures/sample/package.json'), '{"name":"fx","dependencies":{"a":"1.0.0"}}\n');
    writeFileSync(resolve(repo, 'dist/package.json'), '{"name":"dist-pkg","dependencies":{"b":"1.0.0"}}\n');
    const cleanFixtures = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['tests/fixtures/sample/package.json'],
    });
    const cleanGuard = cleanFixtures.results.find((r) => r.name === 'dependency_guard');
    assert.ok(cleanGuard && cleanGuard.ok === true, JSON.stringify(cleanFixtures.results));

    // Manifestos não-JSON (pyproject.toml, requirements-dev.txt, package-lock.json) falham por arquivo inteiro
    writeFileSync(resolve(repo, 'pyproject.toml'), '[project]\nname = "demo"\n[tool.ruff]\nline-length = 100\n');
    writeFileSync(resolve(repo, 'requirements-dev.txt'), 'pytest==8.1.0\n');
    writeFileSync(resolve(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    const frozenRes = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['pyproject.toml', 'requirements-dev.txt', 'package-lock.json', 'tests/fixtures/sample/package.json'],
    });
    const frozenGuard = frozenRes.results.find((r) => r.name === 'dependency_guard');
    assert.ok(frozenGuard && frozenGuard.ok === false && frozenGuard.code === 'DEPENDENCY_FREEZE_VIOLATION', JSON.stringify(frozenRes.results));
    assert.equal(frozenGuard.details.length, 3, JSON.stringify(frozenGuard.details));
    assert.ok(frozenGuard.details.some((d) => d.includes('pyproject.toml')));
    assert.ok(frozenGuard.details.some((d) => d.includes('requirements-dev.txt')));
    assert.ok(frozenGuard.details.some((d) => d.includes('package-lock.json')));

    // Fronteiras diretas da função pura
    assert.equal(isDependencyManifestPath(''), false);
    assert.equal(isDependencyManifestPath('tests/fixtures/sample/package.json'), false);
    assert.equal(isDependencyManifestPath('requirements-dev.txt'), true);
    assert.deepEqual(checkDependencyFreeze({ rules: [], changedFiles: ['package.json'] }), { applicable: false, violations: [] });
    const freezeRule = [{ id: 'DEPENDENCY-FREEZE', level: 'hard', statement: 'Dependências congeladas.' }];
    assert.deepEqual(checkDependencyFreeze({ rules: freezeRule, changedFiles: [] }), { applicable: true, violations: [] });
    assert.deepEqual(hasPackageJsonDependencyChange({ baseText: null, currentText: '{"name":"new-no-deps"}' }), { changed: false, reason: null });
    assert.deepEqual(hasPackageJsonDependencyChange({ baseText: null, currentText: '{"dependencies":{"x":"1"}}' }), { changed: true, reason: 'dependencies_changed' });
    assert.deepEqual(hasPackageJsonDependencyChange({ baseText: null, currentText: '{invalid' }), { changed: true, reason: 'invalid_json' });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: fonte única entre dependency_guard e inspectHarnessDiagnostics (aegis status)', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-dep-freeze-ac3-'));
  try {
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'status-fixture', version: '0.1.0' }));
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), [
      '# Arquitetura',
      '- `DEPENDENCY-FREEZE` [hard]: Não adicionar, remover ou trocar dependências sem exceção humana explícita.',
      '- `ZERO-RUNTIME-DEPS` [hard]: Dependências congeladas; sem novas dependências de runtime.',
      '- `NO-NEW-DEPS` [hard]: Manter dependências congeladas no projeto.',
      '',
    ].join('\n'));
    const rules = loadArchitectureRules(repo);
    const diag = inspectHarnessDiagnostics(repo);
    const byId = new Map(diag.hardRules.map((r) => [r.id, r]));

    for (const r of rules) {
      const guard = checkDependencyFreeze({ rules: [r], changedFiles: [] });
      const entry = byId.get(r.id);
      assert.ok(entry, `Missing diagnostic entry for ${r.id}`);
      assert.equal(entry.mechanisms.includes('check:dependency_guard'), guard.applicable, `Mismatch for ${r.id}`);
      assert.equal(isDependencyFreezeRule(r), guard.applicable, `Predicate mismatch for ${r.id}`);
    }
    assert.equal(byId.get('DEPENDENCY-FREEZE')?.status, 'covered');
    assert.equal(byId.get('ZERO-RUNTIME-DEPS')?.mechanisms.includes('check:dependency_guard'), false);
    assert.equal(byId.get('NO-NEW-DEPS')?.mechanisms.includes('check:dependency_guard'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: seletor AST no eslint.config.js barra .catch vazio e aprova try/catch multi-linha válido', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-empty-catch-ac4-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
      sourceRoots: ['src'],
      typecheckCommand: null,
      lintCommand: ['node', '-e', 'process.exit(0)'],
      testCommand: null,
    }, null, 2)}\n`);
    writeFileSync(resolve(repo, 'src/mod.js'), 'export const base = 1;\n');
    initGitRepo(repo, { initArgs: ['-b', 'main'], add: ['.'], message: 'chore: base' });

    // Cenário limpo: try/catch multi-linha com corpo, .catch com handler e comentário citando .catch(() => {})
    writeFileSync(resolve(repo, 'src/mod.js'), [
      'export const base = 1;',
      '// Evita .catch(() => {}) sem tratamento',
      'export async function handled(fn) {',
      '  try {',
      '    await fn();',
      '  } catch (e) {',
      '    console.error(e);',
      '  }',
      '  return Promise.resolve().catch((e) => console.error(e));',
      '}',
      '',
    ].join('\n'));
    const cleanRes = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['src/mod.js'],
    });
    const cleanLint = cleanRes.results.find((r) => r.name === 'eslint_diff');
    assert.ok(cleanLint && cleanLint.ok === true, `Expected clean try/catch & handled .catch to pass: ${JSON.stringify(cleanRes.results)}`);

    // Cenário sujo: todas as variantes de .catch com callback vazio falham
    writeFileSync(resolve(repo, 'src/mod.js'), [
      'export const base = 1;',
      'export function bad(p) {',
      '  p.catch(() => {});',
      '  p.catch((_e) => {});',
      '  p.catch(function () {',
      '  });',
      '}',
      '',
    ].join('\n'));
    const dirtyRes = runProductCheck({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      allowPaths: ['src/mod.js'],
    });
    const dirtyLint = dirtyRes.results.find((r) => r.name === 'eslint_diff');
    assert.ok(dirtyLint && dirtyLint.ok === false, `Expected empty .catch variants to fail: ${JSON.stringify(dirtyRes.results)}`);
    assert.ok(dirtyLint.details.length >= 3, `Expected >=3 empty .catch violations, got: ${JSON.stringify(dirtyLint.details)}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: perguntas do init expõem explanation/recommended sem opção custom', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-init-questions-ac5-'));
  try {
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'init-q-fixture', version: '0.1.0' }));
    writeFileSync(resolve(repo, 'index.ts'), 'export const x = 1;\n');
    const plan = analyzeProjectForInit(repo, {});
    assert.equal(plan.questions.length, 3);
    for (const q of plan.questions) {
      assert.ok(typeof q.explanation === 'string' && q.explanation.length > 40, q.id);
      assert.ok(q.options.some((o) => o.value === q.recommended), q.id);
      assert.ok(typeof q.recommendedReason === 'string' && q.recommendedReason.length > 10, q.id);
      assert.equal(q.options.some((o) => o.value === 'custom'), false, q.id);
      assert.equal('customField' in q, false, q.id);
    }

    const withAnswers = analyzeProjectForInit(repo, {
      answers: { data: 'local-first', dependencies: 'approval', boundaries: 'modular' },
    });
    assert.ok(withAnswers.architectureMarkdown.includes('`LOCAL-FIRST` [hard]'));
    assert.ok(withAnswers.architectureMarkdown.includes('`DEPENDENCY-APPROVAL` [default]'));
    assert.ok(withAnswers.architectureMarkdown.includes('`MODULE-BOUNDARIES` [default]'));

    assert.throws(
      () => analyzeProjectForInit(repo, { answers: { data: 'local-first', data_custom: '- `X` [hard]: Y.' } }),
      /invalid_init_answers:data_custom/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-1: formatIssueDemand retorna apenas demandText/maxBytes e apara corpo sem regressão', async () => {
  const formatted = formatIssueDemand({ number: 12, title: '  Corrigir fluxo  ', body: '  Detalhes da tarefa  \n\n' });
  assert.deepEqual(Object.keys(formatted).sort(), ['demandText', 'maxBytes']);
  assert.equal(Object.hasOwn(formatted, 'headerBytes'), false);
  assert.equal(Object.hasOwn(formatted, 'totalBytes'), false);
  assert.equal(formatted.demandText, '# Issue #12: Corrigir fluxo\n\nDetalhes da tarefa');
  assert.equal(formatted.maxBytes, workspaceObserverModule.maxDemandBytes);

  const blankBody = formatIssueDemand({ title: 'Sem corpo', body: '   \n\t  ' });
  assert.equal(blankBody.demandText, '# Issue: Sem corpo');

  const rawKept = formatIssueDemand({ title: 'Raw', body: '  <!-- keep -->\n  texto  \n', stripNoise: false });
  assert.equal(rawKept.demandText, '# Issue: Raw\n\n<!-- keep -->\n  texto');

  assert.throws(() => formatIssueDemand({ title: '   ', body: 'ok' }), /invalid_issue_title/u);
  assert.throws(() => formatIssueDemand({ title: 'Grande', body: 'x'.repeat(maxIssueDemandBytes) }), /input_too_large/u);

  const tmpDir = mkdtempSync(resolve(tmpdir(), 'aegis-issue-ac1-'));
  try {
    writeFileSync(resolve(tmpDir, 'issue.md'), '# Titulo local\n\n  Corpo aparado  \n');
    const resolved = await resolveIssueDemand(['issue.md'], { repositoryRoot: tmpDir });
    assert.equal(Object.hasOwn(resolved, 'headerBytes'), false);
    assert.equal(Object.hasOwn(resolved, 'totalBytes'), false);
    assert.equal(resolved.demandText, '# Issue: Titulo local\n\nCorpo aparado');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2: dependency_guard encapsula dependencyManifestFiles preservando detecção de manifestos', () => {
  assert.equal(Object.hasOwn(dependencyGuardModule, 'dependencyManifestFiles'), false);
  assert.equal('dependencyManifestFiles' in dependencyGuardModule, false);
  assert.equal(isDependencyManifestPath('package.json'), true);
  assert.equal(isDependencyManifestPath('requirements-dev.txt'), true);
  assert.equal(isDependencyManifestPath(''), false);
  assert.equal(isDependencyManifestPath(/** @type {any} */ (null)), false);
  assert.equal(isDependencyManifestPath('tests/fixtures/package.json'), false);
});

test('AC-1: observeWorkspace e discoverWorkspace aceitam repositoryRoot relativo preservando contenção', () => {
  const baseDir = mkdtempSync(resolve(tmpdir(), 'aegis-rel-root-ac1-'));
  const subRepo = resolve(baseDir, 'sub');
  const outsideDir = resolve(baseDir, 'outside');
  const prevCwd = process.cwd();
  try {
    for (const d of [resolve(subRepo, 'src'), outsideDir]) mkdirSync(d, { recursive: true });
    writeFileSync(resolve(subRepo, 'src/app.mjs'), 'export const answer = 42;\n');
    writeFileSync(resolve(subRepo, 'file-root.txt'), 'not a dir\n');
    writeFileSync(resolve(outsideDir, 'leak.mjs'), 'export const leak = true;\n');
    symlinkSync(outsideDir, resolve(subRepo, 'link-src'));
    process.chdir(baseDir);
    for (const d of [observeWorkspace('./sub', { skipSkeleton: true }).discovery, workspaceObserverModule.discoverWorkspace('./sub', { skipSkeleton: true })]) {
      assert.equal(d.status, 'SOURCE_OBSERVED');
      assert.deepEqual(d.files.map((f) => f.path), ['src/app.mjs']);
    }
    process.chdir(subRepo);
    const observedDot = observeWorkspace('.', { skipSkeleton: true }).discovery;
    assert.equal(observedDot.status, 'SOURCE_OBSERVED');
    assert.deepEqual(observedDot.files.map((f) => f.path), ['src/app.mjs']);
    assert.throws(() => observeWorkspace('.', { sourceRoots: ['../outside'], skipSkeleton: true }), /invalid_source_root:\.\.\/outside/u);
    assert.throws(() => observeWorkspace('.', { sourceRoots: ['link-src'], skipSkeleton: true }), /discovery_source_root_symlink/u);
    assert.throws(() => observeWorkspace('.', { sourceRoots: ['file-root.txt'], skipSkeleton: true }), /invalid_source_root/u);
    assert.equal(workspaceObserverModule.isInsideProductRoots('node_modules/pkg/index.js', ['.']), false);
    assert.equal(workspaceObserverModule.isInsideProductRoots('app.mjs', ['.']), true);
  } finally {
    process.chdir(prevCwd);
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('AC-2: ast_adapters limpa ramo morto em ast.Call e reutiliza resolveExecutableName em probeAstAdapters', () => {
  assert.equal(readFileSync(resolve(rootDir, 'lib/lib/ast_adapters.mjs'), 'utf8').includes('hasattr(sub, "test")'), false);
  const defaultProbe = probeAstAdapters();
  assert.equal(probeAstAdapters({ pythonBin: '' }).python, defaultProbe.python);
  assert.equal(probeAstAdapters({ pythonBin: undefined }).python, defaultProbe.python);
  assert.equal(probeAstAdapters({ pythonBin: 'aegis-nonexistent-python-binary-xyz' }).python, false);
  if (defaultProbe.python) {
    const pyTestSource = 'import unittest\nclass TestSample(unittest.TestCase):\n    def test_t(self):\n        self.assertEqual(1, 1)\n        self.assertTrue(True)\n    def test_ok(self):\n        v = 1 + 1\n        self.assertEqual(v, 2)\n';
    const entry = analyzeFilesWithAstAdapters([{ path: 'tests/test_sample.py', text: pyTestSource }]).byPath.get('tests/test_sample.py');
    assert.equal(entry?.testAnalysis?.validAssertionCount, 1);
    assert.ok(entry?.testAnalysis?.assertionViolations.some((v) => v.includes('self.assertEqual(1, 1)')));
    assert.ok(entry?.testAnalysis?.assertionViolations.some((v) => v.includes('self.assertTrue(True)')));
  }
});

test('AC-3: aegis clean rejeita argumentos desconhecidos fail-closed sem remover .harness/runtime', () => {
  const repoDir = mkdtempSync(resolve(tmpdir(), 'aegis-clean-ac3-'));
  try {
    const runtimeDir = resolve(repoDir, '.harness/runtime');
    const briefPath = resolve(runtimeDir, 'brief.md');
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(briefPath, '# Brief preservado\n');
    for (const extraArg of ['--foo', 'extra']) {
      const badRes = runAegisCli(repoDir, ['clean', extraArg]);
      assert.notEqual(badRes.status, 0);
      assert.match(badRes.stderr, new RegExp(`unknown_argument:${extraArg.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u'));
      assert.equal(existsSync(briefPath), true);
    }
    const okRes = runAegisCli(repoDir, ['clean']);
    assert.equal(okRes.status, 0);
    assert.match(okRes.stdout, /clean=PASS/u);
    assert.equal(existsSync(runtimeDir), false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AC-5: A9 saída do ESLint universal exige status 0/1, array não-vazio e entradas válidas', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-a9-eslint-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, 'src/app.js'), 'export const v = 1;\n');
    writeFileSync(resolve(repo, 'eslint.config.js'), 'export default [];\n');
    const fakePath = resolve(repo, 'fake-eslint.mjs');
    const runWith = (stdout, status) => {
      writeFileSync(fakePath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${status});\n`);
      chmodSync(fakePath, 0o755);
      return runProjectAudit({ repositoryRoot: repo, sourceRoots: ['src'], eslintCommand: fakePath }).eslint;
    };
    const entry = (messages) => JSON.stringify([{ filePath: resolve(repo, 'src/app.js'), messages }]);

    for (const [stdout, status] of [
      ['[]', 3],
      ['[]', 2],
      ['', 0],
      ['[]', 0],
      ['{}', 0],
      ['"ok"', 0],
      [JSON.stringify([{ filePath: 42, messages: [] }]), 0],
      [JSON.stringify([{ filePath: resolve(repo, 'src/app.js') }]), 0],
      [entry([{ severity: 9, message: 'x', ruleId: 'r', line: 1 }]), 1],
      [entry([{ severity: 2, ruleId: 'r', line: 1 }]), 1],
      ['not json', 0],
    ]) {
      const eslint = runWith(stdout, status);
      assert.equal(eslint.status, 'degraded', `stdout=${stdout} status=${status}`);
      assert.equal(eslint.code, 'AUDIT_ESLINT_UNAVAILABLE');
    }

    const clean = runWith(entry([]), 0);
    assert.equal(clean.status, 'ok');
    assert.equal(clean.filesAnalyzed, 1);
    assert.equal(clean.errors, 0);
    const withError = runWith(entry([{ severity: 2, message: 'boom', ruleId: 'no-boom', line: 1 }]), 1);
    assert.equal(withError.status, 'ok');
    assert.equal(withError.errors, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
