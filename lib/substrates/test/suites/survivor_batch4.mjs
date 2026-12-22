import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { buildDemandBrief, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { evaluateFreshCheckPassStamp } from '../../../lib/check_stamp.mjs';
import {
  parseBriefArgs, parseCheckArgs, parseGuardPathArgs, parseInitArgs, parseStatusArgs,
} from '../../../lib/cli_args.mjs';
import { validateContractStamp, validateReviewStamp } from '../../../lib/contract_verifier.mjs';
import { buildAdaptiveHandoff, executeApplyCommand, executeMigrateContractCommand } from '../../../lib/flow_control.mjs';
import { collectCheckTreeShas } from '../../../lib/git_tree.mjs';
import { handleMcpLine } from '../../../lib/mcp_server.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics } from '../../../lib/project_onboarding.mjs';
import { writeFilesOrderedSafeSync } from '../../../lib/safe_fs.mjs';
import { parseStructuredTestReportContent } from '../../../lib/test_report_parser.mjs';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { observeWorkspace, resolveRuntimePaths } from '../../../lib/workspace_observer.mjs';
import {
  buildWorkspaceSkeleton, computeSkeletonCacheKey, loadTsconfigPathAliases, readTsconfigPathOptions,
} from '../../../lib/workspace_skeleton.mjs';
import { commitAll, git, initGitRepo, rootDir, runAegisCli } from '../_helpers.mjs';

function tempDir(prefix) {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

function writeDeep(base, rel, content) {
  const abs = resolve(base, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function writeConfig(repo, config) {
  writeDeep(repo, '.harness/config/project.json', `${JSON.stringify(config, null, 2)}\n`);
}

test('batch4 B15: skeleton degrada por arquivo (TS parse, adapter parse, sem adapter) e brief expõe', () => {
  const skeleton = buildWorkspaceSkeleton([
    { path: 'src/broken.ts', text: 'export function broken(: number { return 1; }\n' },
    { path: 'src/broken.py', text: 'def broken(:\n    return 1\n' },
    { path: 'src/main.go', text: 'package main\nfunc main() {}\n' },
    { path: 'src/ok.ts', text: 'export const ok = 1;\n' },
  ]);
  assert.deepEqual(skeleton.degraded, [
    { path: 'src/broken.py', reason: 'adapter_parse_error' },
    { path: 'src/broken.ts', reason: 'typescript_parse_error' },
    { path: 'src/main.go', reason: 'no_ast_adapter' },
  ]);

  const repo = tempDir('aegis-batch4-degraded-');
  try {
    writeConfig(repo, { sourceRoots: ['src'] });
    writeDeep(repo, 'src/broken.ts', 'export function broken(: number { return 1; }\n');
    writeDeep(repo, 'src/main.go', 'package main\n');
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Corrigir broken',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.deepEqual(brief.coverage.degradedSkeletonFiles, [
      { path: 'src/main.go', reason: 'no_ast_adapter' },
      { path: 'src/broken.ts', reason: 'typescript_parse_error' },
    ].sort((a, b) => a.path.localeCompare(b.path)));
    assert.ok(renderBriefMarkdown(brief).includes('typescript_parse_error'));
    assert.ok(brief.discovery.reasons.includes('degraded_skeleton_files'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B16: cache hit não reexecuta adapter, preserva imports e chave inclui config', () => {
  const repo = tempDir('aegis-batch4-cache-');
  try {
    const counterPath = resolve(repo, 'invocations.txt');
    const adapterPath = resolve(repo, 'counting_adapter.mjs');
    writeFileSync(counterPath, '0');
    writeFileSync(adapterPath, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import process from 'node:process';",
      `const n = Number.parseInt(readFileSync(${JSON.stringify(counterPath)}, 'utf8'), 10) + 1;`,
      `writeFileSync(${JSON.stringify(counterPath)}, String(n));`,
      "const req = JSON.parse(readFileSync(0, 'utf8'));",
      'const files = {};',
      'for (const f of req.files) files[f.path] = { ok: true, symbols: [], imports: [{ specifier: "std::fmt", names: [] }], identifiers: {} };',
      "process.stdout.write(JSON.stringify({ schema: 'aegis.ast_adapter.v1', files }));",
    ].join('\n'));
    const astAdapters = { '.rs': [process.execPath, adapterPath] };
    writeConfig(repo, { sourceRoots: ['pkg'], astAdapters });
    writeDeep(repo, 'pkg/lib.rs', 'pub fn f() {}\n');

    const first = observeWorkspace(repo);
    assert.equal(readFileSync(counterPath, 'utf8'), '1');
    const second = observeWorkspace(repo, {
      cachedWorkspaceSkeleton: first.workspaceSkeleton,
      cachedSnapshotDigest: first.discovery.sourceSnapshotDigest,
    });
    assert.equal(readFileSync(counterPath, 'utf8'), '1', 'cache hit não roda adapter');
    assert.equal(second.astAnalysis.cacheHit, true);
    assert.deepEqual(second.workspaceSkeleton.adapterImports, [
      { path: 'pkg/lib.rs', imports: [{ specifier: 'std::fmt', names: [] }] },
    ]);

    // Config de adapter diferente invalida a chave e reexecuta.
    writeConfig(repo, { sourceRoots: ['pkg'], astAdapters: { '.rs': [process.execPath, adapterPath, '--v2'] } });
    observeWorkspace(repo, {
      cachedWorkspaceSkeleton: first.workspaceSkeleton,
      cachedSnapshotDigest: first.discovery.sourceSnapshotDigest,
    });
    assert.equal(readFileSync(counterPath, 'utf8'), '2');
    assert.notEqual(
      computeSkeletonCacheKey({ astAdapters }),
      computeSkeletonCacheKey({ astAdapters: { '.rs': [process.execPath, adapterPath, '--v2'] } }),
    );
    assert.notEqual(
      computeSkeletonCacheKey({ pythonBin: 'python3' }),
      computeSkeletonCacheKey({ pythonBin: 'python3.12' }),
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B17: diagnósticos rotulam heurística, avisam package.json inválido e distinguem null/undefined/presença', () => {
  const repo = tempDir('aegis-batch4-diag-');
  try {
    writeDeep(repo, 'src/index.ts', 'export const x = 1;\n');
    writeDeep(repo, 'tsconfig.json', '{"compilerOptions":{"strict":true}}\n');
    writeDeep(repo, 'ARCHITECTURE.md', '# Arquitetura\n- `DEPENDENCY-FREEZE` [hard]: Dependências congeladas.\n');
    writeDeep(repo, 'package.json', '{invalid json');
    writeConfig(repo, { sourceRoots: ['src'], typecheckCommand: ['binario-que-nao-existe-xyz'], lintCommand: null });

    const diag = inspectHarnessDiagnostics(repo, { pathEnv: '' });
    assert.equal(diag.manifestStatus, 'invalid');
    assert.ok(diag.warnings.some((w) => w.includes('package.json inválido')));
    assert.equal(diag.hardRuleCoverageBasis, 'heuristic');
    assert.ok(diag.hardRules.length > 0 && diag.hardRules.every((r) => r.basis === 'heuristic'));
    assert.ok(diag.notes.some((n) => n.includes('heurística')));
    assert.equal(diag.commands.typecheck.state, 'configured');
    assert.equal(diag.commands.typecheck.present, false);
    assert.equal(diag.typecheckReady, false, 'comando configurado ausente não é ready');
    assert.equal(diag.commands.lint.state, 'disabled', 'null = explicitamente desabilitado');
    assert.equal(diag.commands.test.state, 'default', 'undefined com default aplicável = default');
    writeConfig(repo, { sourceRoots: ['src'] });
    rmSync(resolve(repo, 'tsconfig.json'));
    assert.equal(inspectHarnessDiagnostics(repo, { pathEnv: '' }).commands.typecheck.state, 'unconfigured',
      'undefined sem default = não configurado');

    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(plan.manifestStatus, 'invalid');
    assert.ok(plan.warnings.some((w) => w.includes('package.json inválido')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B18: package manager por lockfile/declared, comandos gerados e detecção ancorada no manifesto', () => {
  const cases = [
    ['pnpm-lock.yaml', 'pnpm', ['pnpm', 'exec', 'vitest', 'run', '--reporter=dot', '--silent'], ['pnpm', 'run', 'typecheck']],
    ['yarn.lock', 'yarn', ['yarn', 'vitest', 'run', '--reporter=dot', '--silent'], ['yarn', 'typecheck']],
    ['bun.lock', 'bun', ['bunx', 'vitest', 'run', '--reporter=dot', '--silent'], ['bun', 'run', 'typecheck']],
    ['package-lock.json', 'npm', ['npx', 'vitest', 'run', '--reporter=dot', '--silent'], ['npm', 'run', 'typecheck']],
  ];
  for (const [lockfile, manager, testCommand, typecheckCommand] of cases) {
    const repo = tempDir('aegis-batch4-pm-');
    try {
      writeDeep(repo, 'src/index.ts', 'export const x = 1;\n');
      writeDeep(repo, 'package.json', JSON.stringify({
        name: 'demo',
        scripts: { typecheck: 'tsc --noEmit' },
        devDependencies: { vitest: '^2.0.0', typescript: '^5.0.0' },
      }));
      writeDeep(repo, lockfile, '');
      writeDeep(repo, 'vitest.config.mts', 'export default {};\n');
      const plan = analyzeProjectForInit(repo, { env: {} });
      assert.equal(plan.packageManager.name, manager, lockfile);
      assert.equal(plan.packageManager.lockfile, lockfile);
      assert.deepEqual(plan.projectConfig.testCommand, testCommand, lockfile);
      assert.deepEqual(plan.projectConfig.typecheckCommand, typecheckCommand, lockfile);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  const repo = tempDir('aegis-batch4-anchor-');
  try {
    // Config sem dependência/script não ancora runner nem linter (nada de npx baixar).
    writeDeep(repo, 'src/index.js', 'export const x = 1;\n');
    writeDeep(repo, 'package.json', JSON.stringify({ name: 'demo', packageManager: 'pnpm@9.0.0' }));
    writeDeep(repo, 'package-lock.json', '{}');
    writeDeep(repo, 'eslint.config.mjs', 'export default [];\n');
    writeDeep(repo, 'vitest.config.ts', 'export default {};\n');
    writeDeep(repo, 'jest.config.cjs', 'module.exports = {};\n');
    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(plan.packageManager.name, 'pnpm', 'declared vence lockfile');
    assert.ok(plan.warnings.some((w) => w.includes('packageManager declara pnpm')), 'mismatch declared/lockfile avisado');
    assert.equal(plan.projectConfig.lintCommand, undefined);
    assert.equal(plan.projectConfig.testCommand, undefined);

    // Script de teste significativo ancora; placeholder do npm não.
    writeDeep(repo, 'package.json', JSON.stringify({
      name: 'demo',
      scripts: { test: 'node --test test/' },
    }));
    rmSync(resolve(repo, 'package-lock.json'));
    assert.deepEqual(analyzeProjectForInit(repo, { env: {} }).projectConfig.testCommand, ['npm', 'run', 'test']);
    writeDeep(repo, 'package.json', JSON.stringify({
      name: 'demo',
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }));
    assert.equal(analyzeProjectForInit(repo, { env: {} }).projectConfig.testCommand, undefined);

    // Python: menção em comentário não ancora; dependência declarada ancora.
    const pyRepo = tempDir('aegis-batch4-py-');
    try {
      writeDeep(pyRepo, 'src/app.py', 'def f():\n    return 1\n');
      writeDeep(pyRepo, 'pyproject.toml', '[project]\nname = "demo"\n# usamos ruff e pytest um dia\n');
      let pyPlan = analyzeProjectForInit(pyRepo, { env: {} });
      assert.equal(pyPlan.projectConfig.lintCommand, undefined);
      assert.equal(pyPlan.projectConfig.testCommand, undefined);
      writeDeep(pyRepo, 'pyproject.toml', '[project]\nname = "demo"\ndependencies = ["pytest>=8"]\n\n[tool.ruff]\nline-length = 100\n');
      pyPlan = analyzeProjectForInit(pyRepo, { env: {} });
      assert.deepEqual(pyPlan.projectConfig.testCommand, ['pytest']);
      assert.deepEqual(pyPlan.projectConfig.lintCommand, ['ruff', 'check', '.']);
    } finally {
      rmSync(pyRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B19: comando desconhecido, --flag=value, -- e combinações contraditórias', () => {
  const repo = tempDir('aegis-batch4-cli-');
  try {
    writeConfig(repo, { sourceRoots: ['src'] });
    writeDeep(repo, 'src/index.ts', 'export const x = 1;\n');
    const unknown = runAegisCli(repo, ['chek']);
    assert.equal(unknown.status, 1);
    assert.ok((unknown.stdout + unknown.stderr).includes('unknown_command:chek'));
    const bare = runAegisCli(repo, ['corrigir o login agora']);
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    assert.ok(existsSync(resolve(repo, '.harness/runtime/brief.md')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  assert.deepEqual(parseBriefArgs(['--', '--json demanda']).positional, ['--json demanda']);
  assert.deepEqual(parseCheckArgs(['--allow=src/a.ts,src/b.ts', '--json']).allowPaths, ['src/a.ts', 'src/b.ts']);
  assert.equal(parseGuardPathArgs(['--', '--estranho.ts']).targetPath, '--estranho.ts');
  assert.throws(() => parseCheckArgs(['--allow=']), /missing_argument_for:--allow/u);
  assert.throws(() => parseCheckArgs(['--json=true']), /unknown_argument:--json=true/u);
  assert.throws(() => parseCheckArgs(['--ci', '--base=abc123', '--skip-diff']), /incompatible/u);
  assert.throws(() => parseCheckArgs(['--targeted', '--allow', 'src/a.ts']), /incompatible/u);
  assert.throws(() => parseStatusArgs(['--audit', '--explain']), /incompatible/u);
  assert.throws(() => parseInitArgs(['--dry-run', '--yes']), /incompatible/u);
  assert.throws(() => parseInitArgs(['--no-mcp', '--ide=codex']), /incompatible/u);
});

test('batch4 B20: handoff respeita teto com contrato enorme, cauda omitida e assinaturas capadas', () => {
  const repo = tempDir('aegis-batch4-handoff-');
  try {
    writeConfig(repo, { sourceRoots: ['src'] });
    const authorized = [];
    for (let i = 0; i < 30; i += 1) {
      const rel = `src/mod-${i}.ts`;
      authorized.push(rel);
      const signatures = Array.from({ length: 200 }, (_, j) => `export function fn${i}_${j}(value: string): string { return value + '${'x'.repeat(300)}'; }`).join('\n');
      writeDeep(repo, rel, `${signatures}\n${'// filler\n'.repeat(3000)}`);
    }
    writeDeep(repo, 'src/mod.test.ts', 'export const ok = true;\n');
    const contract = [
      '## Escopo',
      `- Ajustar módulos. ${'detalhe '.repeat(6000)}`,
      '## Arquivos',
      ...authorized.map((rel) => `- \`${rel}\``),
      '- `src/mod.test.ts`',
      '## Decisões',
      '- Risco: normal',
      '## Casos de prova',
      '### AC-1: funciona',
      '- Dado: entrada',
      '- Quando: executa',
      '- Então: retorna',
      '### AC-2: limite',
      '- Dado: entrada enorme',
      '- Quando: executa',
      '- Então: respeita o teto',
      '',
    ].join('\n');
    const contractPath = writeDeep(repo, '.harness/runtime/contract.md', contract);
    const built = buildAdaptiveHandoff({ repositoryRoot: repo, contractPath });
    assert.equal(built.ok, true, JSON.stringify(built.result?.errors));
    const bytes = Buffer.byteLength(built.markdown, 'utf8');
    assert.ok(bytes <= 32_768, `handoff ${bytes} B > 32768`);
    assert.ok(built.markdown.includes('contrato truncado pelo teto do handoff'));
    assert.ok(built.omittedPaths.length > 0);
    assert.ok(built.markdown.includes(`Arquivos omitidos pelo teto do handoff (${built.omittedPaths.length})`));
    assert.ok(built.markdown.includes('Fechamento:'));
    for (const line of built.markdown.split('\n')) {
      if (line.startsWith('export function fn')) assert.ok(line.length <= 242, `assinatura longa: ${line.length}`);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B21: MCP rejeita parse error/batch/id-null/params com códigos JSON-RPC', () => {
  const parse = handleMcpLine('{oops', rootDir);
  assert.equal(parse.error.code, -32700);
  assert.equal(parse.id, null);

  const batch = handleMcpLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]', rootDir);
  assert.equal(batch.error.code, -32600);

  const idNull = handleMcpLine('{"jsonrpc":"2.0","id":null,"method":"ping"}', rootDir);
  assert.equal(idNull.error.code, -32600);

  const badParams = handleMcpLine('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":[]}', rootDir);
  assert.equal(badParams.error.code, -32602);

  const badArgs = handleMcpLine('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"observe","arguments":"x"}}', rootDir);
  assert.equal(badArgs.error.code, -32602);

  const unknownTool = handleMcpLine('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope","arguments":{}}}', rootDir);
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = handleMcpLine('{"jsonrpc":"2.0","id":5,"method":"nope"}', rootDir);
  assert.equal(unknownMethod.error.code, -32601);

  assert.equal(handleMcpLine('{"jsonrpc":"2.0","method":"notifications/initialized"}', rootDir), null);
  const ping = handleMcpLine('{"jsonrpc":"2.0","id":6,"method":"ping"}', rootDir);
  assert.deepEqual(ping.result, {});

  // maxBuffer explícito e erro de spawn na superfície (sem duplicar envelope).
  const serverSource = readFileSync(resolve(rootDir, 'lib/lib/mcp_server.mjs'), 'utf8');
  assert.ok(/MCP_CLI_MAX_BUFFER_BYTES = 8_388_608/u.test(serverSource));
  assert.ok(serverSource.includes('result.error'));
});

test('batch4 B22: tsconfig extends array/package, rebase de baseUrl/paths e alias mais específico', () => {
  const repo = tempDir('aegis-batch4-tsconfig-');
  try {
    writeDeep(repo, 'base/tsconfig.base.json', JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@lib/*': ['lib/*'], '@lib/special/*': ['special/*'] },
      },
    }));
    writeDeep(repo, 'node_modules/@tsconfig/node20/tsconfig.json', JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@pkg/*': ['pkg/*'] } },
    }));
    writeDeep(repo, 'app/tsconfig.json', JSON.stringify({
      extends: ['@tsconfig/node20/tsconfig.json', '../base/tsconfig.base.json'],
      compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
    }));
    const options = readTsconfigPathOptions(resolve(repo, 'app'));
    assert.equal(options.baseUrl, '.');
    assert.deepEqual(options.paths['@app/*'], ['src/*']);
    assert.deepEqual(options.paths['@lib/*'], ['../base/lib/*'], 'paths herdados rebaseados p/ o filho');
    assert.deepEqual(options.paths['@pkg/*'], ['../node_modules/@tsconfig/node20/pkg/*']);

    const aliases = loadTsconfigPathAliases(resolve(repo, 'app'));
    const libIdx = aliases.findIndex((a) => a.prefix === '@lib/');
    const specialIdx = aliases.findIndex((a) => a.prefix === '@lib/special/');
    assert.ok(specialIdx >= 0 && libIdx >= 0 && specialIdx < libIdx, 'prefixo mais longo primeiro');

    // Extends sem extensão .json e ciclo protegido.
    writeDeep(repo, 'app2/tsconfig.json', JSON.stringify({ extends: '../base/tsconfig.base' }));
    assert.deepEqual(readTsconfigPathOptions(resolve(repo, 'app2')).paths['@lib/*'], ['../base/lib/*']);
    writeDeep(repo, 'cycle/tsconfig.json', JSON.stringify({ extends: './tsconfig.json' }));
    assert.equal(readTsconfigPathOptions(resolve(repo, 'cycle')), null, 'ciclo não trava nem inventa paths');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 C3/A7: códigos granulares de selo preservam mapeamentos de guard/trust e avaliação única', () => {
  const repo = tempDir('aegis-batch4-stamp-');
  try {
    writeConfig(repo, { sourceRoots: ['src'] });
    writeDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return a + b; }\n');
    writeDeep(repo, 'src/calc.test.mjs', 'export const ok = true;\n');
    initGitRepo(repo);
    const contractPath = writeDeep(repo, '.harness/runtime/contract.md', [
      '## Escopo', '- Ajustar add em src/calc.mjs.', '## Arquivos',
      '- `src/calc.mjs`', '- `src/calc.test.mjs`', '## Decisões', '- Risco: high',
      '## Casos de prova', '### AC-1: soma', '- Dado: a', '- Quando: add', '- Então: soma', '',
    ].join('\n'));

    // Selo ausente: código granular + guard CONTRACT_UNSEALED + trust UNVERIFIED.
    const missing = validateContractStamp({ repositoryRoot: repo, contractPath });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'CONTRACT_STAMP_MISSING');
    const guard = evaluateGuardPath({ repositoryRoot: repo, targetPath: 'src/calc.mjs', contractPath });
    assert.equal(guard.allowed, false);
    assert.equal(guard.code, 'CONTRACT_UNSEALED');
    const reviewMissing = validateReviewStamp({ repositoryRoot: repo, contractPath });
    assert.equal(reviewMissing.code, 'REVIEW_STAMP_MISSING');

    // Selo inválido (JSON quebrado) distingue de ausente.
    writeDeep(repo, '.harness/runtime/contract-verified.json', '{oops');
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath }).code, 'CONTRACT_STAMP_INVALID');
    rmSync(resolve(repo, '.harness/runtime/contract-verified.json'));

    const snapshot = deriveTrustState({ repositoryRoot: repo, paths: resolveRuntimePaths(repo), mode: 'guard' });
    assert.equal(snapshot.trust.attestations.contractSeal, 'UNVERIFIED');
    assert.equal(snapshot.trust.attestations.reviewS4_1, 'UNVERIFIED');

    // Avaliação única do carimbo fresco: forma {fresh, stamp, scenarioTrace}.
    const evaluated = evaluateFreshCheckPassStamp({
      repositoryRoot: repo,
      contractPath,
      contractVerifiedPath: resolve(repo, '.harness/runtime/contract-verified.json'),
      stampPath: resolve(repo, '.harness/runtime/last-check.json'),
    });
    assert.deepEqual(Object.keys(evaluated).sort(), ['fresh', 'scenarioTrace', 'stamp']);
    assert.equal(evaluated.fresh, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 D4: collect compartilha contexto, índices separados e sem cache entre chamadas', () => {
  const repo = tempDir('aegis-batch4-git-');
  try {
    writeDeep(repo, 'src/a.mjs', 'export const a = 1;\n');
    initGitRepo(repo);
    const clean = collectCheckTreeShas({ repositoryRoot: repo });
    assert.equal(clean.ok, true);
    assert.equal(clean.treeSha, clean.stagedTreeSha);

    writeDeep(repo, 'src/a.mjs', 'export const a = 2;\n');
    git(repo, ['add', 'src/a.mjs']);
    writeDeep(repo, 'src/a.mjs', 'export const a = 3;\n');
    const dirty = collectCheckTreeShas({ repositoryRoot: repo });
    assert.equal(dirty.ok, true);
    assert.notEqual(dirty.treeSha, dirty.stagedTreeSha, 'worktree inclui não-staged; staged não');
    assert.notEqual(dirty.stagedTreeSha, clean.stagedTreeSha);

    commitAll(repo, 'a=3');
    const after = collectCheckTreeShas({ repositoryRoot: repo });
    assert.equal(after.ok, true);
    assert.equal(after.treeSha, after.stagedTreeSha);
    assert.notEqual(after.treeSha, clean.treeSha, 'sem cache entre chamadas: estado novo refletido');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 D5: parser estrito rejeita malformados e relatório vazio falha sem fallback AST', () => {
  const bad = [
    JSON.stringify({ schema: 'aegis.test_report.v1', tests: [{ file: 'a', title: 'x', status: 'weird' }] }),
    JSON.stringify({ schema: 'aegis.test_report.v1', tests: [{ file: 1, title: 'x', status: 'passed' }] }),
    JSON.stringify({ schema: 'aegis.test_report.v1', tests: 'nope' }),
    JSON.stringify({ testResults: [{ name: 'a.test.mjs' }] }),
    JSON.stringify({ testResults: [{ name: 'a.test.mjs', assertionResults: [{ title: 'x', status: 'mystery' }] }] }),
    '<!DOCTYPE x [<!ENTITY e "v">]><testsuite><testcase name="t"/></testsuite>',
    '<testsuite><testcase name="a" name="b"/></testsuite>',
    '<testcase name="t"/>',
    '<testsuite><testcase name="t"><testcase name="u"/></testcase></testsuite>',
    '<testsuite><testcase name="&#0;"/></testsuite>',
    '<testsuite><testcase name="&unknown;"/></testsuite>',
    '<testsuite><testcase/></testsuite>',
    '<testsuite><failure/></testsuite>',
  ];
  for (const raw of bad) assert.equal(parseStructuredTestReportContent(raw), null, raw.slice(0, 60));

  assert.deepEqual(parseStructuredTestReportContent(
    JSON.stringify({ schema: 'aegis.test_report.v1', tests: [] }),
  ), [], 'vazio estruturalmente válido continua [] (caller decide)');
  assert.deepEqual(parseStructuredTestReportContent(
    '<testsuites><testsuite name="s"><testcase classname="a.B" name="t"><skipped/></testcase></testsuite></testsuites>',
  ), [{ file: 'a/B', title: 't', status: 'skipped' }]);

  // Caller: runner customizado com relatório vazio falha (não passa via AST).
  const repo = tempDir('aegis-batch4-empty-report-');
  try {
    writeConfig(repo, {
      sourceRoots: ['src'],
      testCommand: [process.execPath, '-e', "require('node:fs').writeFileSync('.harness/runtime/test-report.json', JSON.stringify({schema:'aegis.test_report.v1',tests:[]}))"],
      testReportFile: '.harness/runtime/test-report.json',
    });
    writeDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return a + b; }\n');
    writeDeep(repo, 'src/calc.test.mjs', [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from './calc.mjs';",
      "test('AC-1: soma', () => { assert.equal(add(2, 3), 5); });",
    ].join('\n') + '\n');
    initGitRepo(repo);
    const res = runAegisCli(repo, ['check', '--json']);
    assert.notEqual(res.status, 0, res.stdout + res.stderr);
    assert.ok((res.stdout + res.stderr).includes('zero casos'), res.stdout + res.stderr);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch4 B4: escrita ordenada com rollback, meta por último e swap de contrato preserva anterior', async () => {
  const repo = tempDir('aegis-batch4-writes-');
  try {
    writeDeep(repo, 'runtime/brief.md', 'old-md');
    writeDeep(repo, 'runtime/brief-meta.json', 'old-meta');
    // Alvo do meio é symlink: preflight falha antes de qualquer escrita.
    symlinkSync(resolve(repo, 'runtime/brief.md'), resolve(repo, 'runtime/link.json'));
    assert.throws(() => writeFilesOrderedSafeSync([
      { path: resolve(repo, 'runtime/brief.md'), content: 'new-md' },
      { path: resolve(repo, 'runtime/link.json'), content: 'x' },
      { path: resolve(repo, 'runtime/brief-meta.json'), content: 'new-meta' },
    ], { repositoryRoot: repo }), /unsafe_write_path/u);
    assert.equal(readFileSync(resolve(repo, 'runtime/brief.md'), 'utf8'), 'old-md');
    assert.equal(readFileSync(resolve(repo, 'runtime/brief-meta.json'), 'utf8'), 'old-meta');

    // Falha no meio (diretório como alvo é pego no preflight; duplicado também).
    assert.throws(() => writeFilesOrderedSafeSync([
      { path: resolve(repo, 'runtime/brief.md'), content: 'a' },
      { path: resolve(repo, 'runtime/brief.md'), content: 'b' },
    ], { repositoryRoot: repo }), /duplicate_target/u);
    assert.equal(readFileSync(resolve(repo, 'runtime/brief.md'), 'utf8'), 'old-md');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // Brief via CLI: meta é o marcador; falha de escrita preserva conjunto anterior.
  const briefRepo = tempDir('aegis-batch4-brief-writes-');
  try {
    writeConfig(briefRepo, { sourceRoots: ['src'] });
    writeDeep(briefRepo, 'src/index.ts', 'export const x = 1;\n');
    assert.equal(runAegisCli(briefRepo, ['brief', 'primeira demanda aqui']).status, 0);
    const metaBefore = readFileSync(resolve(briefRepo, '.harness/runtime/brief-meta.json'), 'utf8');
    const mdBefore = readFileSync(resolve(briefRepo, '.harness/runtime/brief.md'), 'utf8');
    rmSync(resolve(briefRepo, '.harness/runtime/brief.json'));
    mkdirSync(resolve(briefRepo, '.harness/runtime/brief.json'));
    const failed = runAegisCli(briefRepo, ['brief', 'segunda demanda diferente']);
    assert.notEqual(failed.status, 0);
    assert.equal(readFileSync(resolve(briefRepo, '.harness/runtime/brief-meta.json'), 'utf8'), metaBefore, 'meta não avança em falha');
    assert.equal(readFileSync(resolve(briefRepo, '.harness/runtime/brief.md'), 'utf8'), mdBefore, 'brief.md restaurado');
  } finally {
    rmSync(briefRepo, { recursive: true, force: true });
  }

  // Apply/migrate: sucesso troca o par; decisão inválida preserva o par anterior.
  const repo2 = tempDir('aegis-batch4-contract-swap-');
  try {
    writeConfig(repo2, { sourceRoots: ['src'] });
    writeDeep(repo2, 'src/calc.mjs', 'export function add(a, b) { return a + b; }\n');
    writeDeep(repo2, 'src/calc.test.mjs', 'export const ok = true;\n');
    initGitRepo(repo2);
    const paths = resolveRuntimePaths(repo2);
    const decision = {
      schema: 'aegis.contract_semantics.v1',
      scope: ['Ajustar add em src/calc.mjs.'],
      authorizedFiles: [
        { path: 'src/calc.mjs', isNew: false },
        { path: 'src/calc.test.mjs', isNew: false },
      ],
      outOfScope: [],
      decisions: ['Manter zero dependências externas.'],
      risk: 'normal',
      scenarios: [
        { id: 'AC-1', title: 'soma', given: 'a', when: 'add', then: 'soma' },
        { id: 'AC-2', title: 'zero', given: 'zero', when: 'add', then: 'zero' },
      ],
    };
    writeDeep(repo2, '.harness/runtime/decision.json', JSON.stringify(decision));
    const applied = await executeApplyCommand(paths, ['--json'], { emit: false });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const jsonBefore = readFileSync(paths.contractJsonPath, 'utf8');
    const mdBefore = readFileSync(paths.contractMdPath, 'utf8');

    writeDeep(repo2, '.harness/runtime/decision.json', JSON.stringify({ ...decision, scope: [] }));
    const rejected = await executeApplyCommand(paths, ['--json'], { emit: false });
    assert.equal(rejected.ok, false);
    assert.equal(readFileSync(paths.contractJsonPath, 'utf8'), jsonBefore);
    assert.equal(readFileSync(paths.contractMdPath, 'utf8'), mdBefore);

    const migrated = await executeMigrateContractCommand(paths, ['--json'], { emit: false });
    assert.equal(migrated.ok, true, JSON.stringify(migrated));
    assert.equal(migrated.code, 'CONTRACT_ALREADY_JSON');
  } finally {
    rmSync(repo2, { recursive: true, force: true });
  }
});
