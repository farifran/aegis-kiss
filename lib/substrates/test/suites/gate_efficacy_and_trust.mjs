import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  findContractArchitectureViolations,
  findForbiddenImportViolations,
  loadArchitectureRules,
} from '../../../lib/architecture_rules.mjs';
import {
  extractAuthorizedPaths,
  extractContractRisk,
  extractScenarioIds,
  resolveGitHeadSha,
  verifyContractMarkdown,
  writeContractVerificationStamp,
  writeReviewStamp,
} from '../../../lib/contract_verifier.mjs';
import { runProductCheck } from '../../../lib/product_checker.mjs';
import { humanEnvFor, initGitRepo, rootDir, runAegisCli, sealContractInTest } from '../_helpers.mjs';
import { EXPECTED_DETECTORS, GATE_CORPUS_SCHEMA, runGateEfficacyCorpus } from '../gate_corpus.mjs';

const FUZZ_SEED = 0x5a17c0de;

function createMulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function writeFileDeep(baseDir, relPath, content) {
  const target = resolve(baseDir, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function generateAdversarialContract(rng, idx) {
  const nl = pick(rng, ['\n', '\r\n', '\r']);
  const fence = pick(rng, ['```', '````', '~~~']);
  const bidi = pick(rng, ['', '\u202E', '\u200B', '\uFEFF', '\u2066\u2069']);
  const badPath = pick(rng, [
    '../etc/passwd',
    'src/../../package.json',
    'package.json',
    '.harness/config/project.json',
    'aegis',
    '/etc/hosts',
    'src/valid_ok.mjs',
  ]);
  const lines = [
    `# Contrato ${bidi}Fuzz ${idx}`,
    '<!-- comentário HTML fechado -->',
    '## Escopo',
    `Texto adversarial ${bidi} com \`backtick solto e caminho ${badPath}`,
    `${fence}md`,
    '## Arquivos',
    `- \`${badPath}\``,
    '- `src/inside_fence.mjs`',
    fence,
    '## Arquivos',
    `- \`${badPath}\` ${pick(rng, ['', '[novo]', '(somente leitura)'])}`,
    `- \`src/item_${idx}.mjs\` [novo]`,
    `Fora do escopo: \`package.json\` e \`../escape.mjs\``,
    '## Decisões',
    `- Risco: ${pick(rng, ['normal', 'alto', 'invalido', 'NORMAL'])}`,
    '## Casos de prova',
    `### AC-${idx + 1}: caso ${bidi}`,
    '- Dado: entrada gerada',
    '- Quando: parser executa',
    '- Então: não lança exceção',
  ];
  if (rng() > 0.5) lines.push('<!-- comentário não fechado');
  return lines.join(nl);
}

function assertAuthorizedPathSecurity(authorizedPaths, protectedPaths) {
  for (const rel of authorizedPaths) {
    assert.equal(typeof rel, 'string');
    assert.ok(rel.startsWith('src/'), `caminho fora de sourceRoots vazou: ${rel}`);
    assert.ok(!rel.includes('..') && !rel.includes('\0') && !rel.startsWith('/'), `caminho inseguro vazou: ${rel}`);
    for (const prot of protectedPaths) {
      assert.notEqual(rel, prot, `caminho protegido vazou: ${rel}`);
      assert.ok(!rel.startsWith(`${prot}/`), `subcaminho protegido vazou: ${rel}`);
    }
  }
}

function runContractParserFuzz(rng) {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-fuzz-contract-'));
  const protectedPaths = ['package.json', '.harness', 'aegis'];
  try {
    writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({ sourceRoots: ['src'], protectedPaths }));
    writeFileDeep(repo, 'src/valid_ok.mjs', 'export const ok = 1;\n');
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    for (let i = 0; i < 30; i += 1) {
      const md = generateAdversarialContract(rng, i);
      writeFileDeep(repo, '.harness/runtime/contract.md', md);

      const auth1 = extractAuthorizedPaths(md, ['src'], repo, protectedPaths);
      const auth2 = extractAuthorizedPaths(md, ['src'], repo, protectedPaths);
      assert.deepEqual(auth1, auth2);
      assertAuthorizedPathSecurity(auth1.authorizedPaths, protectedPaths);

      const ids1 = extractScenarioIds(md);
      const ids2 = extractScenarioIds(md);
      assert.deepEqual(ids1, ids2);

      const risk1 = extractContractRisk(md);
      const risk2 = extractContractRisk(md);
      assert.deepEqual(risk1, risk2);

      const verify1 = verifyContractMarkdown({ repositoryRoot: repo, contractPath, skipFileLineChecks: true });
      const verify2 = verifyContractMarkdown({ repositoryRoot: repo, contractPath, skipFileLineChecks: true });
      assert.deepEqual(verify1, verify2);
      assert.equal(typeof verify1.ok, 'boolean');
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function generateAdversarialArchitecture(rng, idx) {
  const nl = pick(rng, ['\n', '\r\n', '\r']);
  const token = pick(rng, ['eval', 'Date.now()', 'a+b*(c)?[0]$^\\', 'foo.bar()', '  ', '`innerHTML`']);
  const importSpec = pick(rng, [
    'src/domain -> src/infra',
    '-> missing_from',
    'missing_to ->',
    'src/a -> src/b, src/c -> src/d',
    '  ->  ',
    '`src/x` -> `src/y`',
  ]);
  const lines = [
    `# Arquitetura Fuzz ${idx}`,
    '<!-- bloco ignorado -->',
    '```md',
    '- `IN-FENCE` [hard] [forbid: eval]: deve ser ignorado',
    '```',
    `- \`RULE-${idx}\` [${pick(rng, ['hard', 'default'])}] [forbid: ${token}] [forbid-import: ${importSpec}]: Regra fuzz ${idx}.`,
    `- \`BROKEN-${idx}\` [hard] [forbid:] [forbid-import: ]: Regra com tags vazias.`,
  ];
  if (rng() > 0.6) lines.push('<!-- comentário aberto sem fechar');
  return lines.join(nl);
}

function assertParsedArchitectureRules(rules) {
  for (const rule of rules) {
    assert.ok(typeof rule.id === 'string' && rule.id.length > 0);
    for (const pair of rule.forbidImports ?? []) {
      assert.ok(pair.from.length > 0 && pair.to.length > 0);
    }
  }
}

function runArchitectureParserFuzz(rng) {
  assert.deepEqual(loadArchitectureRules(null), []);
  assert.deepEqual(findContractArchitectureViolations([], ''), []);
  assert.deepEqual(findForbiddenImportViolations({ rules: [], relPath: '', imports: [] }), []);

  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-fuzz-arch-'));
  try {
    for (let i = 0; i < 30; i += 1) {
      const archMd = generateAdversarialArchitecture(rng, i);
      writeFileDeep(repo, 'ARCHITECTURE.md', archMd);
      const rules1 = loadArchitectureRules(repo);
      const rules2 = loadArchitectureRules(repo);
      assert.deepEqual(rules1, rules2);
      assertParsedArchitectureRules(rules1);

      const sampleContract = [
        'Fora do escopo: eval e innerHTML',
        'Não usar eval; sem Date.now().',
        `Linha ${i} com ${pick(rng, ['eval', 'foo.bar()', 'a+b*(c)?[0]$^\\', 'texto limpo'])}.`,
      ].join('\n');
      const v1 = findContractArchitectureViolations(rules1, sampleContract);
      const v2 = findContractArchitectureViolations(rules1, sampleContract);
      assert.deepEqual(v1, v2);

      const imp1 = findForbiddenImportViolations({
        rules: rules1,
        relPath: 'src/domain/order.mjs',
        imports: ['../infra/db.mjs', '../shared/util.mjs', '', './local.mjs'],
      });
      const imp2 = findForbiddenImportViolations({
        rules: rules1,
        relPath: 'src/domain/order.mjs',
        imports: ['../infra/db.mjs', '../shared/util.mjs', '', './local.mjs'],
      });
      assert.deepEqual(imp1, imp2);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

async function setupDiffGuardFuzzRepo() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-fuzz-diffguard-'));
  writeFileDeep(repo, '.harness/config/project.json', JSON.stringify({ sourceRoots: ['src'] }));
  writeFileDeep(repo, 'package.json', JSON.stringify({ name: 'diffguard-fuzz', type: 'module' }));
  writeFileDeep(repo, 'src/fuzz.mjs', 'export const base = 1;\n');
  writeFileDeep(repo, 'src/fuzz.py', 'BASE = 1\n');
  writeFileDeep(repo, 'src/fuzz.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { base } from './fuzz.mjs';",
    "test('AC-1: base', () => { assert.equal(base, 1); });",
    "test('AC-2: base finito', () => { assert.equal(Number.isFinite(base), true); });",
    '',
  ].join('\n'));
  initGitRepo(repo);

  const contractText = [
    '# Contrato',
    '## Escopo',
    'Fuzz diff_guard JS/TS e Python.',
    '## Arquivos',
    '- `src/fuzz.mjs`',
    '- `src/fuzz.py`',
    '- `src/fuzz.test.mjs`',
    '## Decisões',
    '- Risco: normal',
    '## Casos de prova',
    '### AC-1: base',
    '- Dado: módulo base',
    '- Quando: carregado',
    '- Então: exporta base igual a 1',
    '### AC-2: limite finito',
    '- Dado: valor exportado base',
    '- Quando: validado como número finito',
    '- Então: retorna true',
    '',
  ].join('\n');
  const runtimeDir = resolve(repo, '.harness/runtime');
  const contractPath = resolve(runtimeDir, 'contract.md');
  writeFileDeep(repo, '.harness/runtime/contract.md', contractText);
  await writeReviewStamp({ stampPath: resolve(runtimeDir, 'contract-review.json'), contractText, verdict: 'PASS', repositoryRoot: repo });
  await writeContractVerificationStamp({
    stampPath: resolve(runtimeDir, 'contract-verified.json'),
    contractText,
    sourceRoots: ['src'],
    authorizedPaths: ['src/fuzz.mjs', 'src/fuzz.py', 'src/fuzz.test.mjs'],
    baseCommitSha: resolveGitHeadSha(repo),
    repositoryRoot: repo,
  });
  return { repo, contractPath };
}

function buildBenignJsAndPythonPayloads(rng) {
  const jsDirectives = ['// @ts-ignore', '// @ts-nocheck', '// eslint-disable', '/* eslint-disable */'];
  const pyDirectives = ['# noqa', '# type: ignore', '# ruff: noqa', '# pylint: disable=all'];
  const jsLines = ['export const base = 1;'];
  const pyLines = ['BASE = 1'];
  for (let i = 0; i < 6; i += 1) {
    const d1 = pick(rng, jsDirectives);
    const d2 = pick(rng, jsDirectives);
    jsLines.push(`export const tpl_${i} = \`linha A\n${d1}\n${d2}\`;`);
    jsLines.push(`export const str_${i} = "${d1}";`);
    const q = pick(rng, ['"""', "'''"]);
    const pd = pick(rng, pyDirectives);
    pyLines.push(`DOC_${i} = ${q}\n${pd}\n# type: ignore\n${q}`);
    pyLines.push(`INLINE_${i} = "${pd}"`);
  }
  return { jsContent: `${jsLines.join('\n')}\n`, pyContent: `${pyLines.join('\n')}\n` };
}

async function runDiffGuardFuzz(rng) {
  const { repo, contractPath } = await setupDiffGuardFuzzRepo();
  try {
    const { jsContent, pyContent } = buildBenignJsAndPythonPayloads(rng);
    writeFileDeep(repo, 'src/fuzz.mjs', jsContent);
    writeFileDeep(repo, 'src/fuzz.py', pyContent);
    const benignRes = runProductCheck({ repositoryRoot: repo, contractPath });
    const benignScope = benignRes.results.find((r) => r.name === 'scope');
    assert.equal(benignScope?.ok, true, `Scope falhou em diff_guard fuzz: ${JSON.stringify(benignScope)}`);
    const benignDiffStage = benignRes.results.find((r) => r.name === 'diff_guard');
    assert.equal(benignDiffStage?.ok, true, `Falso positivo em diff_guard: ${JSON.stringify(benignDiffStage)}`);

    writeFileDeep(repo, 'src/fuzz.mjs', `${jsContent}// @ts-nocheck\nexport const leak = 1;\n`);
    const jsFailRes = runProductCheck({ repositoryRoot: repo, contractPath });
    const jsFailStage = jsFailRes.results.find((r) => r.name === 'diff_guard');
    assert.equal(jsFailStage?.ok, false, 'Supressão real JS/TS fora de string deveria ser bloqueada');
    assert.equal(jsFailStage?.code, 'DIFF_GUARD_VIOLATION');

    writeFileDeep(repo, 'src/fuzz.mjs', jsContent);
    writeFileDeep(repo, 'src/fuzz.py', `${pyContent}LEAK = 1  # noqa\n`);
    const pyFailRes = runProductCheck({ repositoryRoot: repo, contractPath });
    const pyFailStage = pyFailRes.results.find((r) => r.name === 'diff_guard');
    assert.equal(pyFailStage?.ok, false, 'Supressão real Python fora de string deveria ser bloqueada');
    assert.equal(pyFailStage?.code, 'DIFF_GUARD_VIOLATION');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function buildWorktreeContract(name, moduleFile, testFile) {
  return [
    `# Contrato ${name}`,
    '## Escopo',
    `Atualizar ${moduleFile} de forma isolada no worktree ${name}.`,
    '## Arquivos',
    `- \`${moduleFile}\``,
    `- \`${testFile}\``,
    '## Decisões',
    '- Risco: normal',
    '## Casos de prova',
    '### AC-1: comportamento atualizado',
    `- Dado: função exportada em ${moduleFile}`,
    '- Quando: chamada no teste',
    '- Então: retorna o novo valor esperado',
    '### AC-2: tipo numérico finito',
    `- Dado: retorno da função em ${moduleFile}`,
    '- Quando: verificado como inteiro positivo',
    '- Então: permanece maior que zero',
    '',
  ].join('\n');
}

function setupWorktreeFixture() {
  const baseTmp = mkdtempSync(resolve(tmpdir(), 'aegis-worktree-e2e-'));
  const mainRepo = resolve(baseTmp, 'main');
  const wtA = resolve(baseTmp, 'wt-a');
  const wtB = resolve(baseTmp, 'wt-b');
  mkdirSync(mainRepo, { recursive: true });
  writeFileDeep(mainRepo, '.gitignore', '.harness/runtime/\n');
  writeFileDeep(mainRepo, '.harness/config/project.json', JSON.stringify({ sourceRoots: ['src'] }, null, 2));
  writeFileDeep(mainRepo, 'package.json', JSON.stringify({ name: 'wt-e2e', type: 'module' }, null, 2));
  writeFileDeep(mainRepo, 'src/alpha.mjs', 'export function alpha() { return 1; }\n');
  writeFileDeep(mainRepo, 'src/beta.mjs', 'export function beta() { return 2; }\n');
  writeFileDeep(mainRepo, 'src/alpha.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { alpha } from './alpha.mjs';",
    "test('AC-1: alpha', () => { assert.equal(alpha(), 1); });",
    "test('AC-2: alpha positivo', () => { assert.ok(alpha() > 0); });",
    '',
  ].join('\n'));
  writeFileDeep(mainRepo, 'src/beta.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { beta } from './beta.mjs';",
    "test('AC-1: beta', () => { assert.equal(beta(), 2); });",
    "test('AC-2: beta positivo', () => { assert.ok(beta() > 0); });",
    '',
  ].join('\n'));
  initGitRepo(mainRepo);
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-a', wtA], { cwd: mainRepo });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-b', wtB], { cwd: mainRepo });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'diverge-a'], { cwd: wtA });
  return { baseTmp, wtA, wtB };
}

async function prepareWorktreeContract(wtDir, name, moduleFile, testFile) {
  const env = humanEnvFor(wtDir);
  const briefRes = runAegisCli(wtDir, ['brief', `ajustar ${moduleFile}`], env);
  assert.equal(briefRes.status, 0, briefRes.stderr || briefRes.stdout);
  writeFileDeep(wtDir, '.harness/runtime/contract.md', buildWorktreeContract(name, moduleFile, testFile));
  const revRes = runAegisCli(wtDir, ['record-review', 'PASS'], env);
  assert.equal(revRes.status, 0, revRes.stderr || revRes.stdout);
  const sealRes = await sealContractInTest(wtDir, { env });
  assert.equal(sealRes.status, 0, sealRes.stderr || sealRes.stdout);
  return JSON.parse(readFileSync(resolve(wtDir, '.harness/runtime/contract-verified.json'), 'utf8'));
}

function runCorpusCliJsonAsync() {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [resolve(rootDir, 'lib/substrates/test/gate_corpus.mjs'), '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test('AC-1: Corpus determinístico de eficácia do gate mede captura 100% e falso-bloqueio 0%', async () => {
  const cliPromise = runCorpusCliJsonAsync();
  const run1 = await runGateEfficacyCorpus();
  const run2 = await runGateEfficacyCorpus();

  assert.equal(run1.schema, GATE_CORPUS_SCHEMA);
  assert.equal(run1.captureRate, 1, `Falha de captura no corpus: ${JSON.stringify(run1.cases.filter((c) => !c.passed))}`);
  assert.equal(run1.falseBlockRate, 0, `Falso bloqueio no corpus: ${JSON.stringify(run1.cases.filter((c) => !c.passed))}`);
  assert.equal(run1.capturedDefects, run1.seededDefects);
  assert.equal(run1.falseBlocks, 0);
  assert.deepEqual(Object.keys(run1.byDetector), [...EXPECTED_DETECTORS]);

  for (const detector of EXPECTED_DETECTORS) {
    const stats = run1.byDetector[detector];
    assert.ok(stats.seededDefects >= 1, `${detector} sem defeito semeado`);
    assert.ok(stats.benignControls >= 1, `${detector} sem controle benigno`);
    assert.equal(stats.captureRate, 1, `${detector} abaixo de 100% captura`);
    assert.equal(stats.falseBlockRate, 0, `${detector} teve falso-bloqueio`);
  }

  assert.equal(run1.digest, run2.digest);
  assert.deepEqual(run1, run2);

  const cliRes = await cliPromise;
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.equal(cliJson.schema, GATE_CORPUS_SCHEMA);
  assert.equal(cliJson.digest, run1.digest);
  assert.deepEqual(cliJson, run1);
});

test('AC-2: Fuzz determinístico com seed fixa blinda parsers de contrato, arquitetura e diff_guard', async () => {
  const rng = createMulberry32(FUZZ_SEED);
  runContractParserFuzz(rng);
  runArchitectureParserFuzz(rng);
  await runDiffGuardFuzz(rng);
});

test('AC-3: Dois git worktree paralelos isolam contrato, selo, guard-path, check e verify-staged', async () => {
  const { baseTmp, wtA, wtB } = setupWorktreeFixture();
  try {
    const stampA = await prepareWorktreeContract(wtA, 'wt-a', 'src/alpha.mjs', 'src/alpha.test.mjs');
    const stampB = await prepareWorktreeContract(wtB, 'wt-b', 'src/beta.mjs', 'src/beta.test.mjs');

    assert.equal(stampA.baseCommitSha, resolveGitHeadSha(wtA));
    assert.equal(stampB.baseCommitSha, resolveGitHeadSha(wtB));
    assert.notEqual(stampA.baseCommitSha, stampB.baseCommitSha);
    assert.deepEqual(stampA.authorizedPaths, ['src/alpha.mjs', 'src/alpha.test.mjs']);
    assert.deepEqual(stampB.authorizedPaths, ['src/beta.mjs', 'src/beta.test.mjs']);

    assert.equal(runAegisCli(wtA, ['guard-path', 'src/alpha.mjs']).status, 0);
    assert.notEqual(runAegisCli(wtA, ['guard-path', 'src/beta.mjs']).status, 0);
    assert.equal(runAegisCli(wtB, ['guard-path', 'src/beta.mjs']).status, 0);
    assert.notEqual(runAegisCli(wtB, ['guard-path', 'src/alpha.mjs']).status, 0);

    writeFileDeep(wtA, 'src/alpha.mjs', 'export function alpha() { return 10; }\n');
    writeFileDeep(wtA, 'src/alpha.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { alpha } from './alpha.mjs';",
      "test('AC-1: alpha', () => { assert.equal(alpha(), 10); });",
      "test('AC-2: alpha positivo', () => { assert.ok(alpha() > 0); });",
      '',
    ].join('\n'));
    writeFileDeep(wtB, 'src/beta.mjs', 'export function beta() { return 20; }\n');
    writeFileDeep(wtB, 'src/beta.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { beta } from './beta.mjs';",
      "test('AC-1: beta', () => { assert.equal(beta(), 20); });",
      "test('AC-2: beta positivo', () => { assert.ok(beta() > 0); });",
      '',
    ].join('\n'));

    execFileSync('git', ['add', '--', 'src/alpha.mjs', 'src/alpha.test.mjs'], { cwd: wtA });
    execFileSync('git', ['add', '--', 'src/beta.mjs', 'src/beta.test.mjs'], { cwd: wtB });

    const checkA = runAegisCli(wtA, ['check']);
    assert.equal(checkA.status, 0, checkA.stderr || checkA.stdout);
    const stagedA = runAegisCli(wtA, ['verify-staged']);
    assert.equal(stagedA.status, 0, stagedA.stderr || stagedA.stdout);

    const checkB = runAegisCli(wtB, ['check']);
    assert.equal(checkB.status, 0, checkB.stderr || checkB.stdout);
    const stagedB = runAegisCli(wtB, ['verify-staged']);
    assert.equal(stagedB.status, 0, stagedB.stderr || stagedB.stdout);
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
});
