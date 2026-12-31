import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolveNodeExecutable } from '../../../lib/brief_injection.mjs';
import { evaluatePreCommitGate, formatDoctorReport, formatPreCommitReport, runHarnessDoctor } from '../../../lib/doctor.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import { contractData, initGitRepo, rootDir, runAegisCli, sealContractInTest, writeContractFixture, writeContractInRepo } from '../_helpers.mjs';

function makeHealthyRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'phase3-demo', type: 'module' }));
  writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
    sourceRoots: ['src'],
    typecheckCommand: null,
    lintCommand: null,
    testCommand: ['node', '--test', '--test-reporter=./node_modules/@farifran/aegis/lib/lib/node_test_reporter.mjs', '--test-reporter-destination=.harness/runtime/test-report.json', 'src/app.test.mjs'],
    testReportFile: '.harness/runtime/test-report.json',
  }, null, 2));
  writeFileSync(resolve(repo, 'ARCHITECTURE.md'), '# Arquitetura\n## Regras\n- `PRODUCT-BOUNDARY` [hard]: Só editar src/.\n');
  writeFileSync(resolve(repo, '.gitignore'), 'node_modules\n.harness/runtime/\n');
  writeFileSync(resolve(repo, 'src/app.mjs'), 'export function doubleVal(n) { return n * 2; }\n');
  writeFileSync(resolve(repo, 'src/app.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { doubleVal } from './app.mjs';",
    "test('AC-1: positivo', () => { assert.equal(doubleVal(2), 4); });",
    "test('AC-2: zero', () => { assert.equal(doubleVal(0), 0); });",
    '',
  ].join('\n'));
  initGitRepo(repo);
  return repo;
}

function writePhase3Contract(repo) {
  writeContractInRepo(repo, contractData({
    scope: ['Ajustar doubleVal.'],
    authorizedFiles: ['src/app.mjs', 'src/app.test.mjs'],
    scenarios: [
      ['positivo', 'entrada 2', 'chama doubleVal', 'retorna 4'],
      ['zero', 'entrada 0', 'chama doubleVal', 'retorna 0'],
    ],
  }));
}

function copyPackageSnapshot(targetPkgDir) {
  mkdirSync(resolve(targetPkgDir, '.opencode/plugins'), { recursive: true });
  cpSync(resolve(rootDir, 'package.json'), resolve(targetPkgDir, 'package.json'));
  cpSync(resolve(rootDir, '.opencode/plugins/aegis-brief.mjs'), resolve(targetPkgDir, '.opencode/plugins/aegis-brief.mjs'));
  cpSync(resolve(rootDir, 'lib'), resolve(targetPkgDir, 'lib'), {
    recursive: true,
    filter: (src) => !src.includes('/substrates/test') && !src.includes('\\substrates\\test'),
  });
}

function assertDoctorFailureCases(repo) {
  const lowNode = runHarnessDoctor(repo, { nodeVersion: '20.11.0' });
  assert.equal(lowNode.ok, false);
  assert.equal(lowNode.status, 'FAIL');
  assert.ok(lowNode.checks.some((c) => c.code === 'DOCTOR_NODE_UNSUPPORTED' && c.fixHint));

  writeFileSync(resolve(repo, '.gitignore'), 'node_modules/\n.harness/runtime/\n');
  const slashWarn = runHarnessDoctor(repo, { nodeVersion: '22.5.0' });
  assert.equal(slashWarn.ok, true);
  assert.ok(slashWarn.checks.some((c) => c.code === 'DOCTOR_GITIGNORE_SYMLINK_HAZARD'));

  mkdirSync(resolve(repo, '.opencode/plugins'), { recursive: true });
  writeFileSync(resolve(repo, '.opencode/plugins/aegis-brief.mjs'), '// Shim gerado por `aegis init`\nexport {};\n');
  const legacyFail = runHarnessDoctor(repo, { nodeVersion: '22.5.0' });
  assert.equal(legacyFail.ok, false);
  assert.ok(legacyFail.checks.some((c) => c.code === 'OPENCODE_PLUGIN_LEGACY_EXTENSION' && c.fixHint));

  writeFileSync(resolve(repo, '.opencode/plugins/aegis-brief.js'), "export { default } from '../../node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs';\n");
  const brokenTarget = runHarnessDoctor(repo, { nodeVersion: '22.5.0' });
  assert.equal(brokenTarget.ok, false);
  assert.ok(brokenTarget.checks.some((c) => c.code === 'DOCTOR_ADAPTER_BROKEN_TARGET' && c.fixHint));

  mkdirSync(resolve(repo, '.git/hooks'), { recursive: true });
  writeFileSync(resolve(repo, '.git/hooks/pre-commit'), '#!/bin/sh\n[ -f .harness/runtime/contract.md ] && exec ./aegis verify-staged\n');
  const cliFail = runAegisCli(repo, ['doctor', '--json']);
  assert.equal(cliFail.status, 1);
  const parsed = JSON.parse(cliFail.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.checks.some((c) => c.code === 'DOCTOR_PRECOMMIT_BUGGY_GUARD' && c.fixHint));
  assert.ok(formatDoctorReport(parsed).includes('[AEGIS][DOCTOR] FAIL'));
}

function assertDoctorEdgeRegressions() {
  const cfgRepo = makeHealthyRepo('aegis-p3-cfgbad-');
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-p3-extsym-'));
  const pyRepo = mkdtempSync(resolve(tmpdir(), 'aegis-p3-pyonly-'));
  const emptyRepo = mkdtempSync(resolve(tmpdir(), 'aegis-p3-empty-'));
  try {
    // Pré-init (repo vazio, sem config nem src/): warn, nunca fail por
    // raiz padrão inexistente; AGENTS sem bloco também é warn, não pass.
    const preInit = runHarnessDoctor(emptyRepo, { nodeVersion: '22.5.0' });
    assert.ok(preInit.checks.some((c) => c.code === 'DOCTOR_CONFIG_MISSING' && c.status === 'warn'));
    assert.equal(preInit.checks.some((c) => c.code === 'DOCTOR_SOURCE_ROOTS_MISSING'), false);
    assert.ok(preInit.checks.some((c) => c.code === 'DOCTOR_AGENTS_MISSING' && c.status === 'warn'));
    assert.ok(analyzeProjectForInit(emptyRepo, { env: {} }).warnings.some((w) => w.includes('inexistente')));
    // Config presente apontando p/ raiz ausente: fail, e o fixHint não
    // manda rodar init de novo (init não cria a raiz: seria loop).
    mkdirSync(resolve(emptyRepo, '.harness/config'), { recursive: true });
    writeFileSync(resolve(emptyRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    const missingRoot = runHarnessDoctor(emptyRepo, { nodeVersion: '22.5.0' })
      .checks.find((c) => c.code === 'DOCTOR_SOURCE_ROOTS_MISSING');
    assert.equal(missingRoot?.status, 'fail');
    assert.equal(missingRoot?.fixHint?.includes('init'), false);

    writeFileSync(resolve(cfgRepo, '.harness/config/project.json'), '{ invalid');
    const brokenCli = runAegisCli(cfgRepo, ['doctor', '--json']);
    assert.equal(brokenCli.status, 1);
    assert.ok(JSON.parse(brokenCli.stdout).checks.some((c) => c.code === 'DOCTOR_CONFIG_INVALID' && c.fixHint));

    writeFileSync(resolve(cfgRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'], lintCommand: 42 }));
    assert.ok(runHarnessDoctor(cfgRepo, { nodeVersion: '22.5.0' }).checks.some((c) => c.code === 'DOCTOR_CONFIG_INVALID'));

    writeFileSync(resolve(cfgRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: [123] }));
    assert.ok(runHarnessDoctor(cfgRepo, { nodeVersion: '22.5.0' }).checks.some((c) => c.code === 'DOCTOR_CONFIG_INVALID'));

    writeFileSync(resolve(cfgRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(cfgRepo, '.gitignore'), '.harness/runtime/\n');
    assert.ok(runHarnessDoctor(cfgRepo, { nodeVersion: '22.5.0' }).checks.some((c) => c.code === 'DOCTOR_GITIGNORE_NODE_MODULES_MISSING'));

    mkdirSync(resolve(cfgRepo, '.agents'), { recursive: true });
    writeFileSync(resolve(cfgRepo, '.agents/hooks.json'), '{"PreToolUse":[{"command":"node ./aegis_hook.mjs"}]}\n');
    assert.ok(runHarnessDoctor(cfgRepo, { nodeVersion: '22.5.0' }).checks.some((c) => c.code === 'DOCTOR_ADAPTER_BROKEN_TARGET'));
    rmSync(resolve(cfgRepo, '.agents'), { recursive: true, force: true });

    writeFileSync(resolve(extDir, 'evil.js'), 'export default {};\n');
    mkdirSync(resolve(cfgRepo, '.opencode/plugins'), { recursive: true });
    symlinkSync(resolve(extDir, 'evil.js'), resolve(cfgRepo, '.opencode/plugins/aegis-brief.js'));
    assert.ok(runHarnessDoctor(cfgRepo, { nodeVersion: '22.5.0' }).checks.some((c) => c.code === 'DOCTOR_ADAPTER_UNSAFE'));

    mkdirSync(resolve(pyRepo, 'pkg'), { recursive: true });
    mkdirSync(resolve(pyRepo, '.harness/config'), { recursive: true });
    writeFileSync(resolve(pyRepo, 'pyproject.toml'), '[project]\nname = "py-only"\n');
    writeFileSync(resolve(pyRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['pkg'] }));
    writeFileSync(resolve(pyRepo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(pyRepo, '.git'), 'gitdir: /tmp/fake-worktree-gitdir\n');
    const pyChecks = runHarnessDoctor(pyRepo, { nodeVersion: '22.5.0' }).checks;
    assert.ok(pyChecks.some((c) => c.code === 'DOCTOR_GITIGNORE_OK'));
    assert.ok(pyChecks.some((c) => c.code === 'DOCTOR_PRECOMMIT_WORKTREE'));
  } finally {
    rmSync(cfgRepo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
    rmSync(pyRepo, { recursive: true, force: true });
    rmSync(emptyRepo, { recursive: true, force: true });
  }
}

test('AC-1: aegis doctor diagnostica saúde do harness com code e fixHint', () => {
  const repo = makeHealthyRepo('aegis-p3-doctor-');
  const nonGit = mkdtempSync(resolve(tmpdir(), 'aegis-p3-nogit-'));
  try {
    mkdirSync(resolve(nonGit, 'src'), { recursive: true });
    const noGitReport = runHarnessDoctor(nonGit, { nodeVersion: '22.5.0' });
    assert.equal(noGitReport.ok, false);
    assert.ok(noGitReport.checks.some((c) => c.code === 'DOCTOR_GIT_MISSING' && c.fixHint));

    const healthyCli = runAegisCli(repo, ['doctor', '--json']);
    assert.equal(healthyCli.status, 0, healthyCli.stderr);
    const healthyJson = JSON.parse(healthyCli.stdout);
    assert.equal(healthyJson.ok, true);
    assert.equal(healthyJson.schema, 'aegis.doctor.v1');
    assert.ok(healthyJson.checks.some((c) => c.code === 'DOCTOR_GITIGNORE_OK'));
    assert.ok(healthyJson.checks.some((c) => c.code === 'DOCTOR_ADAPTER_OPTIONAL'));

    assertDoctorFailureCases(repo);
    assertDoctorEdgeRegressions();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

async function assertPreCommitSealedCycle(repo) {
  assert.equal(runAegisCli(repo, ['brief', 'ajustar doubleVal']).status, 0);
  writePhase3Contract(repo);
  const unsealed = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(unsealed.status, 1);
  assert.equal(JSON.parse(unsealed.stdout).code, 'PRECOMMIT_UNSEALED_CONTRACT');

  assert.equal(runAegisCli(repo, ['record-review', 'PASS']).status, 0);
  assert.equal((await sealContractInTest(repo)).status, 0);
  writeFileSync(resolve(repo, 'src/app.mjs'), 'export function doubleVal(n) { return n + n; }\n');
  writeFileSync(resolve(repo, 'src/app.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { doubleVal } from './app.mjs';",
    "test('AC-1: positivo', () => { assert.equal(doubleVal(2), 4); assert.equal(doubleVal(3), 6); });",
    "test('AC-2: zero', () => { assert.equal(doubleVal(0), 0); });",
    '',
  ].join('\n'));
  execFileSync('git', ['add', 'src/app.mjs', 'src/app.test.mjs'], { cwd: repo });

  const stale = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).code, 'STAGED_CHECK_STALE');

  const checkRes = runAegisCli(repo, ['check']);
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const pass = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(pass.status, 0, pass.stderr);
  const passJson = JSON.parse(pass.stdout);
  assert.equal(passJson.code, 'STAGED_CHECK_PASS');
  assert.ok(formatPreCommitReport(passJson).includes('[AEGIS][PRE-COMMIT] PASS'));

  execFileSync('git', ['commit', '-qm', 'apply doubleVal'], { cwd: repo });
  const residual = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(residual.status, 0, residual.stderr);
  const residualJson = JSON.parse(residual.stdout);
  assert.equal(residualJson.code, 'PRECOMMIT_RESIDUAL_CONTRACT');
  assert.equal(residualJson.skipped, true);

  // Novo rascunho após commit (digest diferente do selo anterior) deve bloquear, não pular
  writeContractFixture(resolve(repo, '.harness/runtime/contract.md'), contractData({
    scope: ['Nova tarefa não selada.'],
    authorizedFiles: ['src/app.mjs', 'src/app.test.mjs'],
    scenarios: [
      ['positivo', 'entrada 2', 'chama doubleVal', 'retorna 4'],
      ['zero', 'entrada 0', 'chama doubleVal', 'retorna 0'],
    ],
  }));
  const editedDraft = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(editedDraft.status, 1);
  assert.equal(JSON.parse(editedDraft.stdout).code, 'PRECOMMIT_UNSEALED_CONTRACT');

  // Rascunho sem selo algum com brief-meta.json de commit anterior também deve bloquear
  rmSync(resolve(repo, '.harness/runtime/contract-verified.json'), { force: true });
  const unsealedAfterOldBrief = runAegisCli(repo, ['pre-commit', '--json']);
  assert.equal(unsealedAfterOldBrief.status, 1);
  assert.equal(JSON.parse(unsealedAfterOldBrief.stdout).code, 'PRECOMMIT_UNSEALED_CONTRACT');
}

test('AC-2: aegis pre-commit protege contrato selado sem quebrar commits triviais ou residuais', async () => {
  const repo = makeHealthyRepo('aegis-p3-precommit-');
  const outside = mkdtempSync(resolve(tmpdir(), 'aegis-p3-ext-'));
  try {
    copyPackageSnapshot(resolve(repo, 'node_modules/@farifran/aegis'));
    const noContract = runAegisCli(repo, ['pre-commit', '--json']);
    assert.equal(noContract.status, 0, noContract.stderr);
    const noContractJson = JSON.parse(noContract.stdout);
    assert.equal(noContractJson.code, 'PRECOMMIT_NO_CONTRACT');
    assert.equal(noContractJson.skipped, true);

    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    const extTarget = resolve(outside, 'secret.md');
    writeFileSync(extTarget, '# externo\n');
    symlinkSync(extTarget, resolve(repo, '.harness/runtime/contract.md'));
    const unsafeRes = evaluatePreCommitGate({
      repositoryRoot: repo,
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
      contractVerifiedPath: resolve(repo, '.harness/runtime/contract-verified.json'),
      briefMetaPath: resolve(repo, '.harness/runtime/brief-meta.json'),
      stampPath: resolve(repo, '.harness/runtime/last-check.json'),
    });
    assert.equal(unsafeRes.ok, false);
    assert.equal(unsafeRes.code, 'PRECOMMIT_CONTRACT_UNSAFE');
    rmSync(resolve(repo, '.harness/runtime/contract.md'), { force: true });

    await assertPreCommitSealedCycle(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('AC-3: init --git-hook gera script shell seguro compatível com ausência de contrato', async () => {
  const repo = makeHealthyRepo('aegis-p3-githook-');
  try {
    const plan = analyzeProjectForInit(repo, { env: {} });
    const written = await writeInitArtifacts(repo, plan, { gitHook: true });
    assert.ok(written.created.includes('.git/hooks/pre-commit'));
    const hookPath = resolve(repo, '.git/hooks/pre-commit');
    const hookText = readFileSync(hookPath, 'utf8');
    assert.match(hookText, /if \[ -f \.harness\/runtime\/contract\.json \]; then/u);
    assert.match(hookText, /exec npx @farifran\/aegis pre-commit/u);
    assert.equal(hookText.includes('] &&'), false);

    const execWithoutContract = spawnSync('sh', [hookPath], { cwd: repo, encoding: 'utf8', timeout: 5_000 });
    assert.equal(execWithoutContract.status, 0, execWithoutContract.stderr);

    const doctorAfter = runHarnessDoctor(repo, { nodeVersion: '22.5.0' });
    assert.ok(doctorAfter.checks.some((c) => c.code === 'DOCTOR_PRECOMMIT_OK'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: adaptador OpenCode v2 gera shim .js e brief_injection resolve node fora do Node padrão', async () => {
  assert.equal(resolveNodeExecutable('/opt/homebrew/bin/node', { node: '26.3.0' }), '/opt/homebrew/bin/node');
  assert.equal(resolveNodeExecutable('C:\\Program Files\\nodejs\\node.exe', { node: '22.0.0' }), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(resolveNodeExecutable('/Users/dev/.opencode/bin/opencode', { node: '26.3.0', bun: '1.4.4' }), 'node');
  assert.equal(resolveNodeExecutable('/Users/dev/.opencode/bin/opencode', { node: '26.3.0' }), 'node');
  assert.equal(resolveNodeExecutable('', {}), 'node');

  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-p3-opencode-init-'));
  const legacyRepo = mkdtempSync(resolve(tmpdir(), 'aegis-p3-opencode-legacy-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.opencode'), { recursive: true });
    mkdirSync(resolve(repo, 'node_modules/@farifran/aegis'), { recursive: true });
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'oc-demo' }));
    writeFileSync(resolve(repo, 'node_modules/@farifran/aegis/package.json'), JSON.stringify({ name: '@farifran/aegis' }));

    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(plan.ide.adapter, 'opencode-plugin');
    assert.deepEqual(plan.ide.files, ['.opencode/plugins/aegis-brief.js']);
    const written = await writeInitArtifacts(repo, plan, {});
    assert.ok(written.created.includes('.opencode/plugins/aegis-brief.js'));
    // Init em projeto Node já grava o .gitignore que o doctor cobra
    // (runtime + node_modules sem barra), sem warn pós-init.
    const gitignore = readFileSync(resolve(repo, '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('.harness/runtime/\n'));
    assert.ok(gitignore.split('\n').includes('node_modules'));
    assert.ok(runHarnessDoctor(repo, { nodeVersion: '22.5.0' }).checks
      .some((c) => c.code === 'DOCTOR_GITIGNORE_OK'));
    assert.equal(existsSync(resolve(repo, '.opencode/plugins/aegis-brief.mjs')), false);

    mkdirSync(resolve(legacyRepo, 'src'), { recursive: true });
    mkdirSync(resolve(legacyRepo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(legacyRepo, '.opencode/plugins'), { recursive: true });
    writeFileSync(resolve(legacyRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(legacyRepo, '.opencode/plugins/aegis-brief.mjs'), '// Shim gerado por `aegis init`\nexport {};\n');
    const diag = inspectHarnessDiagnostics(legacyRepo, { nodeVersion: '22.5.0' });
    assert.ok(diag.updateRecommendations.some((r) => r.includes('aegis-brief.mjs') && r.includes('aegis-brief.js')));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(legacyRepo, { recursive: true, force: true });
  }
});

test('AC-5: teste de fumaça headless do OpenCode v2 valida injeção real do brief sem custo de LLM', async () => {
  const consumer = mkdtempSync(resolve(tmpdir(), 'aegis-p3-opencode-smoke-'));
  try {
    mkdirSync(resolve(consumer, 'src'), { recursive: true });
    mkdirSync(resolve(consumer, '.harness/config'), { recursive: true });
    mkdirSync(resolve(consumer, '.opencode/plugins'), { recursive: true });
    writeFileSync(resolve(consumer, 'package.json'), JSON.stringify({ name: 'oc-smoke', type: 'module' }));
    writeFileSync(resolve(consumer, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(consumer, 'src/billing_discount.mjs'), 'export function calculateBillingDiscount(subtotal, rate) { return subtotal * rate; }\n');
    initGitRepo(consumer);

    copyPackageSnapshot(resolve(consumer, 'node_modules/@farifran/aegis'));
    const shimPath = resolve(consumer, '.opencode/plugins/aegis-brief.js');
    writeFileSync(
      shimPath,
      "// Shim gerado por `aegis init`: o plugin real vive no pacote instalado.\nexport { AegisBriefPlugin, default } from '../../node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs';\n",
    );

    const prompt = 'ajustar calculateBillingDiscount para validar taxa negativa';
    const probe = spawnSync('opencode', ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (probe.status === 0) {
      spawnSync(
        'opencode',
        ['run', '--standalone', '--archived', '--model', 'invalid-provider/invalid-model', prompt],
        { cwd: consumer, encoding: 'utf8', timeout: 25_000 },
      );
    } else {
      const mod = await import(pathToFileURL(shimPath).href);
      let registeredHook = null;
      await mod.default.setup({
        location: { directory: consumer },
        session: {
          hook: async (name, fn) => {
            if (name === 'prompt') registeredHook = fn;
          },
        },
      });
      assert.equal(typeof registeredHook, 'function');
      const event = { prompt: { text: prompt, files: [] } };
      registeredHook(event);
      assert.ok(event.prompt.text.includes('src/billing_discount.mjs'));
    }

    const briefPath = resolve(consumer, '.harness/runtime/brief.md');
    const dedupePath = resolve(consumer, '.harness/runtime/brief-injected.json');
    assert.equal(existsSync(briefPath), true, 'OpenCode v2 deve gerar .harness/runtime/brief.md');
    assert.equal(existsSync(dedupePath), true, 'OpenCode v2 deve gravar brief-injected.json');
    assert.ok(readFileSync(briefPath, 'utf8').includes('src/billing_discount.mjs'));
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});
