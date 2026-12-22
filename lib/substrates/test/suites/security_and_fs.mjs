import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { loadArchitectureRules } from '../../../lib/architecture_rules.mjs';
import { analyzeFilesWithAstAdapters } from '../../../lib/ast_adapters.mjs';
import * as briefRendererModule from '../../../lib/brief_renderer.mjs';
import { buildDemandBrief } from '../../../lib/brief_renderer.mjs';
import * as contractVerifierModule from '../../../lib/contract_verifier.mjs';
import {
  clearContractVerificationStamp,
  readSafeContractText,
  resolveGitHeadSha,
  validateContractStamp,
  verifyContractMarkdown,
  writeContractVerificationStamp,
} from '../../../lib/contract_verifier.mjs';
import { resolveIssueDemand } from '../../../lib/issue_intake.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import * as productCheckerModule from '../../../lib/product_checker.mjs';
import {
  clearCheckPassStamp,
  computeCheckStateFingerprint,
  describeLocalNodeRuntime,
  formatCheckReport,
  hasFreshCheckPassStamp,
  runProductCheck,
  writeCheckPassStamp,
} from '../../../lib/product_checker.mjs';
import * as projectOnboardingModule from '../../../lib/project_onboarding.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import * as safeFsModule from '../../../lib/safe_fs.mjs';
import {
  defaultMaxDirtyDigestBytes,
  defaultMaxSafeReadBytes,
  defaultMaxSkeletonReadBytes,
  readSafeFileBytes,
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
  resolveSafePathInRoot,
  writeFileAtomicSafe,
} from '../../../lib/safe_fs.mjs';
import * as sourceEvidenceModule from '../../../lib/source_evidence.mjs';
import { buildSourceEvidence } from '../../../lib/source_evidence.mjs';
import { buildSanitizedEnv, buildSanitizedGitEnv, defaultGitTimeoutMs, defaultSubprocessEnvAllowlist, sanitizePathEnv } from '../../../lib/subprocess_env.mjs';
import { parseStructuredTestReportFile } from '../../../lib/test_report_parser.mjs';
import * as workspaceObserverModule from '../../../lib/workspace_observer.mjs';
import {
  loadProjectConfig,
  maxIssueDemandBytes,
  observeWorkspace,
  readCachedSkeleton,
  resolveRuntimePaths,
  writeFileAtomic,
} from '../../../lib/workspace_observer.mjs';
import { humanEnvFor, initGitRepo, rootDir } from '../_helpers.mjs';
async function withPatchedProcessEnv(patch, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(patch)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of saved.entries()) {
      if (prev === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = prev;
    }
  }
}

test('AC-1: Sanitização fail-closed e filtro de PATH relativo em lib/lib/subprocess_env.mjs', () => {
  assert.equal(Object.isFrozen(defaultSubprocessEnvAllowlist), true);
  assert.equal(defaultSubprocessEnvAllowlist.includes('PATH'), true);
  assert.equal(defaultSubprocessEnvAllowlist.includes('OPENCODE_API_KEY'), false);
  assert.equal(defaultSubprocessEnvAllowlist.includes('NODE_OPTIONS'), false);
  assert.equal(defaultSubprocessEnvAllowlist.includes('GIT_DIR'), false);

  const mixedPath = ['.', '/usr/bin', './evil-bin', '/bin', ''].join(delimiter);
  const expectedSafePath = ['/usr/bin', '/bin'].join(delimiter);
  assert.equal(sanitizePathEnv(mixedPath), expectedSafePath);
  assert.equal(sanitizePathEnv(['.', './evil-bin'].join(delimiter)), '');
  assert.equal(sanitizePathEnv(null), '');

  const baseEnv = {
    PATH: mixedPath,
    HOME: '/tmp/home',
    LANG: 'C.UTF-8',
    GOPATH: '/tmp/go',
    OPENCODE_API_KEY: 'sk-secret-key-123',
    GITHUB_TOKEN: `${'ghp'}_123456789012345678901234567890123456`,
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    NODE_OPTIONS: '--require /nonexistent/evil.cjs',
    LD_PRELOAD: '/tmp/evil.so',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    BASH_ENV: '/tmp/evil.sh',
    PYTHONPATH: '/tmp/evil-py',
    GIT_DIR: '/tmp/evil.git',
    GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
    AEGIS_SRC_DIRS: 'untrusted-dir',
  };
  const overrides = {
    AEGIS_SRC_DIRS: 'src,lib',
    HOME: null,
    constructor: 'polluted',
    prototype: 'polluted',
  };
  Object.defineProperty(overrides, '__proto__', { value: 'polluted', enumerable: true });

  const env = buildSanitizedEnv(overrides, { baseEnv });
  assert.equal(env['PATH'], expectedSafePath);
  assert.equal(env['LANG'], 'C.UTF-8');
  assert.equal(env['GOPATH'], '/tmp/go');
  assert.equal(env['AEGIS_SRC_DIRS'], 'src,lib');
  assert.equal(Object.hasOwn(env, 'HOME'), false);
  for (const blocked of [
    'OPENCODE_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS',
    'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'PYTHONPATH', 'GIT_DIR', 'GIT_CONFIG_PARAMETERS',
  ]) {
    assert.equal(Object.hasOwn(env, blocked), false, `Chave sensível/injeção não deveria vazar: ${blocked}`);
  }
  assert.equal(Object.hasOwn(env, '__proto__'), false);
  assert.equal(Object.hasOwn(env, 'constructor'), false);
  assert.equal(Object.hasOwn(env, 'prototype'), false);
  assert.equal(Object.getPrototypeOf(env), Object.prototype);

  const gitEnv = buildSanitizedGitEnv(null, { baseEnv });
  assert.equal(gitEnv['GIT_TERMINAL_PROMPT'], '0');
  assert.equal(gitEnv['PATH'], expectedSafePath);
  assert.equal(Object.hasOwn(gitEnv, 'GIT_DIR'), false);
  assert.equal(Object.hasOwn(gitEnv, 'GIT_CONFIG_PARAMETERS'), false);
  assert.equal(Object.hasOwn(gitEnv, 'OPENCODE_API_KEY'), false);

  assert.deepEqual(buildSanitizedEnv(null, { baseEnv: null }), {});
  assert.deepEqual(buildSanitizedEnv(null, { baseEnv: /** @type {any} */ ('invalid') }), {});
  assert.deepEqual(buildSanitizedEnv({ TZ: 'UTC' }, { baseEnv: /** @type {any} */ (42) }), { TZ: 'UTC' });
});

async function setupEnvIsolationFixture(tmpRepo, fakeBashDir) {
  const fakeBashBin = resolve(fakeBashDir, 'bash');
  writeFileSync(fakeBashBin, [
    '#!/bin/sh',
    'if [ -n "${OPENCODE_API_KEY:-}" ] || [ -n "${GITHUB_TOKEN:-}" ] || [ -n "${BASH_ENV:-}" ] || [ -n "${NODE_OPTIONS:-}" ] || [ -n "${LD_PRELOAD:-}" ] || [ -n "${GIT_DIR:-}" ] || [ -n "${GIT_WORK_TREE:-}" ]; then',
    '  echo "leaked_env_in_bash_n" >&2', '  exit 98', 'fi', 'exec /bin/bash "$@"',
  ].join('\n') + '\n');
  chmodSync(fakeBashBin, 0o755);

  mkdirSync(resolve(tmpRepo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(tmpRepo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(tmpRepo, 'scripts'), { recursive: true });
  mkdirSync(resolve(tmpRepo, 'src'), { recursive: true });
  cpSync(resolve(rootDir, 'eslint.config.js'), resolve(tmpRepo, 'eslint.config.js'));
  symlinkSync(resolve(rootDir, 'node_modules'), resolve(tmpRepo, 'node_modules'), 'dir');

  writeFileSync(resolve(tmpRepo, '.gitignore'), 'node_modules\n.harness/runtime/\n');
  writeFileSync(resolve(tmpRepo, 'package.json'), `${JSON.stringify({ name: 'ac2-env-fixture', type: 'module' }, null, 2)}\n`);
  writeFileSync(resolve(tmpRepo, '.harness/config/project.json'), `${JSON.stringify({
    sourceRoots: ['src'],
    typecheckCommand: null,
    lintCommand: ['node', 'scripts/check_clean_env.mjs', 'lint'],
    extraChecks: [{ name: 'guardrail:env', command: ['node', 'scripts/check_clean_env.mjs', 'extra'] }],
    testCommand: ['node', '--test', 'src/app.test.mjs'],
  }, null, 2)}\n`);
  writeFileSync(resolve(tmpRepo, 'scripts/check_clean_env.mjs'), [
    "import process from 'node:process';",
    "const forbidden = ['OPENCODE_API_KEY', 'GITHUB_TOKEN', 'LD_PRELOAD', 'GIT_DIR', 'GIT_WORK_TREE'];",
    'for (const key of forbidden) { if (Object.hasOwn(process.env, key)) { process.stderr.write(`leaked:${key}\\n`); process.exit(1); } }',
    "if ((process.env.NODE_OPTIONS || '').includes('/nonexistent/evil.cjs')) { process.stderr.write('leaked:NODE_OPTIONS\\n'); process.exit(1); }",
  ].join('\n') + '\n');
  writeFileSync(resolve(tmpRepo, 'src/app.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(resolve(tmpRepo, 'src/helper.sh'), '#!/usr/bin/env bash\necho base\n');
  writeFileSync(resolve(tmpRepo, 'src/app.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './app.mjs';\ntest('base', () => assert.equal(add(1, 1), 2));\n");
  initGitRepo(tmpRepo, { email: 'test@example.com', name: 'Test', add: ['.'], message: 'init' });

  const baseHead = resolveGitHeadSha(tmpRepo);
  assert.ok(baseHead);
  const contractPath = resolve(tmpRepo, '.harness/runtime/contract.md');
  const contractText = [
    '## Escopo', '- Atualizar src/app.mjs, src/helper.sh e src/app.test.mjs.',
    '## Arquivos', '- `src/app.mjs`', '- `src/helper.sh`', '- `src/app.test.mjs`',
    '## Casos de prova',
    '### AC-1: Soma limpa\n- Dado: dois inteiros válidos\n- Quando: add é invocado\n- Então: retorna a soma sem vazar ambiente',
    '### AC-2: Ambiente isolado\n- Dado: processo pai contaminado\n- Quando: testes executam\n- Então: variáveis proibidas estão ausentes',
  ].join('\n') + '\n';
  writeFileSync(contractPath, contractText);
  await writeContractVerificationStamp({
    stampPath: resolve(tmpRepo, '.harness/runtime/contract-verified.json'),
    contractText,
    sourceRoots: ['src'],
    authorizedPaths: ['src/app.mjs', 'src/helper.sh', 'src/app.test.mjs'],
    baseCommitSha: baseHead,
  });
  return contractPath;
}

test('AC-2: Isolamento de ambiente em runProductCheck (git, lint, eslint_diff, extraChecks, tests)', async () => {
  const tmpRepo = mkdtempSync(resolve(tmpdir(), 'aegis-ac2-env-'));
  const fakeBashDir = mkdtempSync(resolve(tmpdir(), 'aegis-ac2-bash-'));
  try {
    const contractPath = await setupEnvIsolationFixture(tmpRepo, fakeBashDir);
    writeFileSync(resolve(tmpRepo, 'src/app.mjs'), 'export function add(a, b) {\n  return a + b;\n}\nexport function multiply(a, b) {\n  return a * b;\n}\n');
    writeFileSync(resolve(tmpRepo, 'src/helper.sh'), '#!/usr/bin/env bash\necho updated\n');
    writeFileSync(resolve(tmpRepo, 'src/app.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import process from 'node:process';",
      "import test from 'node:test';",
      "import { add, multiply } from './app.mjs';",
      "test('AC-1: soma e multiplica', () => { assert.equal(add(2, 3), 5); assert.equal(multiply(2, 3), 6); });",
      "test('AC-2: ambiente sanitizado nos testes', () => {",
      "  for (const key of ['OPENCODE_API_KEY', 'GITHUB_TOKEN', 'LD_PRELOAD', 'GIT_DIR', 'GIT_WORK_TREE']) {",
      '    assert.equal(Object.hasOwn(process.env, key), false);',
      '  }',
      "  assert.equal((process.env.NODE_OPTIONS || '').includes('/nonexistent/evil.cjs'), false);",
      '});',
    ].join('\n') + '\n');

    const report = await withPatchedProcessEnv({
      PATH: [fakeBashDir, process.env['PATH'] || '/usr/bin:/bin'].join(delimiter),
      OPENCODE_API_KEY: 'sk-poison-ac2',
      GITHUB_TOKEN: `${'ghp'}_poison_token_12345678901234567890123456`,
      BASH_ENV: '/nonexistent/evil-bash-env.sh',
      NODE_OPTIONS: '--require /nonexistent/evil.cjs',
      LD_PRELOAD: '/tmp/evil.so',
      GIT_DIR: '/nonexistent/git-dir',
      GIT_WORK_TREE: '/nonexistent/worktree',
    }, () => runProductCheck({ repositoryRoot: tmpRepo, contractPath }));

    assert.equal(report.ok, true, formatCheckReport(report));
    const eslintDiffStep = report.results.find((r) => r.name === 'eslint_diff');
    assert.ok(eslintDiffStep && eslintDiffStep.ok, 'eslint_diff deve executar ativamente (não pulado)');
    const staticStep = report.results.find((r) => r.name === 'static_checks');
    assert.ok(staticStep && staticStep.ok && staticStep.summary.includes('imports AST'));
    const extraStep = report.results.find((r) => r.name === 'guardrail:env');
    assert.ok(extraStep && extraStep.ok);
    const testsStep = report.results.find((r) => r.name === 'product_tests');
    assert.ok(testsStep && testsStep.ok);
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
    rmSync(fakeBashDir, { recursive: true, force: true });
  }
});

async function assertRealNodeProbeSanitized() {
  const tmpBinDir = mkdtempSync(resolve(tmpdir(), 'aegis-ac3-node-'));
  try {
    const fakeNodePath = resolve(tmpBinDir, 'node');
    writeFileSync(fakeNodePath, '#!/bin/sh\nif [ -n "${OPENCODE_API_KEY:-}" ] || [ -n "${NODE_OPTIONS:-}" ]; then\n  exit 99\nfi\necho 24.5.0\n');
    chmodSync(fakeNodePath, 0o755);

    const realProbe = await withPatchedProcessEnv({
      OPENCODE_API_KEY: 'sk-probe-secret',
      NODE_OPTIONS: '--require /nonexistent/evil.cjs',
    }, () => describeLocalNodeRuntime({
      env: { PATH: ['.', './evil-bin', tmpBinDir].join(delimiter) },
      currentMajor: 20,
      execPath: '/usr/local/bin/node',
    }));

    assert.deepEqual(realProbe, {
      preferredDir: tmpBinDir,
      major: 24,
      envPrefix: `PATH="${tmpBinDir}:$PATH"`,
    });
  } finally {
    rmSync(tmpBinDir, { recursive: true, force: true });
  }
}

test('AC-3: Probe de runtime Node puro, sem cache global e imune a PATH hijacking relativo', async () => {
  const probedCandidates = [];
  const fakeReadMajor = (candidate) => {
    probedCandidates.push(candidate);
    if (candidate.startsWith('/opt/node24/bin')) return 24;
    if (candidate.startsWith('/opt/node26/bin')) return 26;
    return 0;
  };

  const first = describeLocalNodeRuntime({
    env: { PATH: ['.', './evil-bin', '/opt/node24/bin'].join(delimiter) },
    currentMajor: 20,
    execPath: '/usr/local/bin/node',
    readMajor: fakeReadMajor,
  });
  assert.deepEqual(first, { preferredDir: '/opt/node24/bin', major: 24, envPrefix: 'PATH="/opt/node24/bin:$PATH"' });
  assert.equal(probedCandidates.length, 1);
  assert.equal(probedCandidates[0]?.startsWith('/opt/node24/bin'), true);

  const second = describeLocalNodeRuntime({
    env: { PATH: '/opt/node26/bin' },
    currentMajor: 20,
    execPath: '/usr/local/bin/node',
    readMajor: fakeReadMajor,
  });
  assert.deepEqual(second, {
    preferredDir: '/opt/node26/bin',
    major: 26,
    envPrefix: 'PATH="/opt/node26/bin:$PATH" NODE_OPTIONS="--no-experimental-webstorage"',
  });

  const alreadyModern22 = describeLocalNodeRuntime({
    env: { PATH: '/opt/node26/bin' },
    currentMajor: 22,
    execPath: '/usr/local/bin/node',
    readMajor: () => { throw new Error('não deveria sondar quando currentMajor >= 22'); },
  });
  assert.deepEqual(alreadyModern22, { preferredDir: null, major: 22, envPrefix: null });

  const alreadyModern25 = describeLocalNodeRuntime({
    env: { PATH: '/opt/node26/bin' },
    currentMajor: 25,
    execPath: '/usr/local/bin/node',
    readMajor: () => { throw new Error('não deveria sondar quando currentMajor >= 22'); },
  });
  assert.deepEqual(alreadyModern25, { preferredDir: null, major: 25, envPrefix: 'NODE_OPTIONS="--no-experimental-webstorage"' });

  const noAlt = describeLocalNodeRuntime({
    env: { PATH: ['.', './evil-bin', '/opt/empty/bin'].join(delimiter) },
    currentMajor: 20,
    execPath: '/usr/local/bin/node',
    readMajor: () => 0,
  });
  assert.deepEqual(noAlt, { preferredDir: null, major: 20, envPrefix: null });

  await assertRealNodeProbeSanitized();
});

test('AC-4: Blindagem de git (anti-GIT_DIR, timeout real e ancestralidade) em contract_verifier.mjs e project_onboarding.mjs', async () => {
  assert.equal(defaultGitTimeoutMs, 15_000);
  const tmpGitRepo = mkdtempSync(resolve(tmpdir(), 'aegis-ac4-git-'));
  const nonGitDir = mkdtempSync(resolve(tmpdir(), 'aegis-ac4-nongit-'));
  const slowGitDir = mkdtempSync(resolve(tmpdir(), 'aegis-ac4-slowgit-'));
  try {
    mkdirSync(resolve(tmpGitRepo, '.harness/runtime'), { recursive: true });
    mkdirSync(resolve(tmpGitRepo, 'src'), { recursive: true });
    writeFileSync(resolve(tmpGitRepo, 'src/a.mjs'), 'export const x = 1;\n');
    initGitRepo(tmpGitRepo, { email: 'test@example.com', name: 'Test', add: ['.'], message: 'init' });

    const realHead = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: tmpGitRepo, encoding: 'utf8' }).trim();
    const contractPath = resolve(tmpGitRepo, '.harness/runtime/contract.md');
    const stampPath = resolve(tmpGitRepo, '.harness/runtime/contract-verified.json');
    const contractText = '## Escopo\n- ok\n## Arquivos\n- `src/a.mjs`\n## Casos de prova\n### AC-1\n- Dado: a\n- Quando: b\n- Então: c\n### AC-2\n- Dado: d\n- Quando: e\n- Então: f\n';
    writeFileSync(contractPath, contractText);
    await writeContractVerificationStamp({
      stampPath,
      contractText,
      sourceRoots: ['src'],
      authorizedPaths: ['src/a.mjs'],
      baseCommitSha: realHead,
    });

    await withPatchedProcessEnv({
      GIT_DIR: '/nonexistent/hijack.git',
      GIT_WORK_TREE: '/nonexistent/hijack-tree',
    }, () => {
      assert.equal(resolveGitHeadSha(tmpGitRepo), realHead);
      const stampRes = validateContractStamp({ repositoryRoot: tmpGitRepo, contractPath, sourceRoots: ['src'] });
      assert.equal(stampRes.ok, true, stampRes.reason ?? '');
      assert.equal(stampRes.baseCommitSha, realHead);
      assert.equal(inspectHarnessDiagnostics(tmpGitRepo).gitRepo, true);
      assert.equal(inspectHarnessDiagnostics(nonGitDir).gitRepo, false);
    });

    const slowGitBin = resolve(slowGitDir, 'git');
    writeFileSync(slowGitBin, '#!/bin/sh\nsleep 2\necho deadbeef\n');
    chmodSync(slowGitBin, 0o755);

    await withPatchedProcessEnv({
      PATH: [slowGitDir, process.env['PATH'] || '/usr/bin:/bin'].join(delimiter),
    }, () => {
      assert.equal(resolveGitHeadSha(tmpGitRepo, { timeoutMs: 100 }), null);
      const timedOutStamp = validateContractStamp({
        repositoryRoot: tmpGitRepo,
        contractPath,
        sourceRoots: ['src'],
        timeoutMs: 100,
      });
      assert.equal(timedOutStamp.ok, false);
      assert.equal(inspectHarnessDiagnostics(tmpGitRepo, { gitTimeoutMs: 100 }).gitRepo, false);
    });
  } finally {
    rmSync(tmpGitRepo, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(slowGitDir, { recursive: true, force: true });
  }
});

test('AC-5: Reuso da fonte única em ast_adapters.mjs e preservação de exports de product_checker.mjs', async () => {
  const tmpDir = mkdtempSync(resolve(tmpdir(), 'aegis-ac5-ast-'));
  try {
    const adapterPath = resolve(tmpDir, 'mock_adapter.mjs');
    writeFileSync(adapterPath, [
      "import { readFileSync } from 'node:fs';",
      "import process from 'node:process';",
      "if (Object.hasOwn(process.env, 'OPENCODE_API_KEY') || Object.hasOwn(process.env, 'NODE_OPTIONS')) process.exit(2);",
      "if (process.env.PYTHONDONTWRITEBYTECODE !== '1' || process.env.PYTHONUTF8 !== '1') process.exit(3);",
      "const payload = JSON.parse(readFileSync(0, 'utf8'));",
      'const files = {};',
      'for (const f of payload.files) {',
      '  files[f.path] = { ok: true, symbols: [], imports: [], identifiers: {} };',
      '}',
      "process.stdout.write(JSON.stringify({ schema: 'aegis.ast_adapter.v1', files }));",
    ].join('\n') + '\n');

    const analysis = await withPatchedProcessEnv({
      OPENCODE_API_KEY: 'sk-secret-ast-ac5',
      NODE_OPTIONS: '--require /nonexistent/evil.cjs',
    }, () => analyzeFilesWithAstAdapters(
      [{ path: 'src/demo.mocklang', text: 'fn hello() {}' }],
      { astAdapters: { '.mocklang': [process.execPath, adapterPath] } },
    ));

    assert.equal(analysis.activeExtensions.has('.mocklang'), true);
    assert.equal(analysis.degradedExtensions.size, 0);
    assert.equal(analysis.byPath.has('src/demo.mocklang'), true);

    assert.deepEqual(Object.keys(productCheckerModule).sort(), [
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
    ]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function assertAtomicWriteEscapeBlocked(repo, paths) {
  await assert.rejects(() => writeFileAtomic(resolve(paths.runtimeDir, 'probe-rooted.txt'), 'escape', { repositoryRoot: repo }), /unsafe_write_path:/u);
  await assert.rejects(() => writeFileAtomic(resolve(paths.runtimeDir, 'probe-legacy.txt'), 'escape'), /unsafe_write_path:/u);
  await assert.rejects(() => writeFileAtomicSafe(resolve(paths.runtimeDir, 'probe-direct.txt'), 'escape', { repositoryRoot: repo }), /unsafe_write_path:/u);
  await assert.rejects(
    () => writeContractVerificationStamp({
      stampPath: paths.contractVerifiedPath, contractText: '# c\n', sourceRoots: ['src'], authorizedPaths: ['src/a.js'], repositoryRoot: repo,
    }),
    /unsafe_(?:contract_stamp|project_config)_symlink/u,
  );
  await assert.rejects(
    () => writeCheckPassStamp({
      repositoryRoot: repo, contractPath: paths.contractMdPath, contractVerifiedPath: paths.contractVerifiedPath, stampPath: paths.lastCheckPath,
    }),
    /unsafe_last_check_stamp_symlink/u,
  );
  await assert.rejects(
    () => writeInitArtifacts(repo, { projectConfig: { sourceRoots: ['src'] }, architectureMarkdown: '# Arch\n' }),
    /unsafe_init_symlink:\.harness\/config\/project\.json/u,
  );
}

async function assertSymlinkCleanEscapeBlocked(mode, cliPath) {
  const repo = mkdtempSync(resolve(tmpdir(), `aegis-safefs-ac1-${mode}-`));
  const extDir = mkdtempSync(resolve(tmpdir(), `aegis-safefs-ac1-ext-${mode}-`));
  try {
    const sentinelPath = resolve(extDir, 'sentinel.txt');
    writeFileSync(sentinelPath, 'KEEP_SENTINEL');
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, 'src/a.js'), 'export const a = 1;\n');

    if (mode === 'grandparent') {
      symlinkSync(extDir, resolve(repo, '.harness'));
    } else {
      mkdirSync(resolve(repo, '.harness'), { recursive: true });
      symlinkSync(extDir, resolve(repo, '.harness/runtime'));
      symlinkSync(extDir, resolve(repo, '.harness/config'));
    }

    const paths = resolveRuntimePaths(repo);
    const beforeEntries = readdirSync(extDir).sort();
    await assertAtomicWriteEscapeBlocked(repo, paths);
    assert.deepEqual(readdirSync(extDir).sort(), beforeEntries, `${mode}: nenhuma escrita pode escapar para extDir`);

    const extRuntimeBase = mode === 'grandparent' ? resolve(extDir, 'runtime') : extDir;
    mkdirSync(extRuntimeBase, { recursive: true });
    const extContractStamp = resolve(extRuntimeBase, 'contract-verified.json');
    const extLastCheck = resolve(extRuntimeBase, 'last-check.json');
    writeFileSync(extContractStamp, '{"keep":true}\n');
    writeFileSync(extLastCheck, '{"keep":true}\n');

    assert.doesNotThrow(() => clearContractVerificationStamp(paths.contractVerifiedPath, { repositoryRoot: repo }));
    assert.doesNotThrow(() => clearCheckPassStamp(paths.lastCheckPath, { repositoryRoot: repo }));
    assert.equal(readFileSync(extContractStamp, 'utf8'), '{"keep":true}\n');
    assert.equal(readFileSync(extLastCheck, 'utf8'), '{"keep":true}\n');

    const cleanRes = spawnSync(process.execPath, [cliPath, 'clean'], { cwd: repo, env: humanEnvFor(repo), encoding: 'utf8' });
    assert.notEqual(cleanRes.status, 0, `${mode}: aegis clean deve falhar fechado sob symlink`);
    assert.match(cleanRes.stderr, /unsafe_runtime_symlink/u);
    assert.equal(existsSync(sentinelPath), true);
    assert.equal(readFileSync(sentinelPath, 'utf8'), 'KEEP_SENTINEL');
    assert.equal(existsSync(extContractStamp), true);
    assert.equal(existsSync(extLastCheck), true);
    assert.deepEqual(removeSafePath(paths.runtimeDir, { repositoryRoot: repo, recursive: true, throwOnUnsafe: false }), { status: 'UNSAFE_PATH', removed: false });
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
}

test('AC-1: Escrita atômica, limpeza de selos e aegis clean bloqueiam escape por symlink ancestral e pai', async () => {
  const cliPath = resolve(rootDir, 'lib/aegis_cli.mjs');
  await assertSymlinkCleanEscapeBlocked('grandparent', cliPath);
  await assertSymlinkCleanEscapeBlocked('parent', cliPath);
});

test('AC-2: Primitivas de leitura segura bloqueiam symlink ancestral/folha, diretório, excedente de bytes e entradas malformadas', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac2-'));
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac2-ext-'));
  try {
    const validTextPath = resolve(repo, 'valid.txt');
    const validJsonPath = resolve(repo, 'valid.json');
    const badJsonPath = resolve(repo, 'broken.json');
    const bigFilePath = resolve(repo, 'big.txt');
    const subDirPath = resolve(repo, 'subdir');
    const extFilePath = resolve(extDir, 'secret.txt');

    writeFileSync(validTextPath, 'hello safe fs');
    writeFileSync(validJsonPath, JSON.stringify({ ok: true, count: 3 }));
    writeFileSync(badJsonPath, '{not-valid-json');
    writeFileSync(bigFilePath, 'A'.repeat(64));
    mkdirSync(subDirPath, { recursive: true });
    writeFileSync(extFilePath, '{"leaked":true}');

    const leafLinkPath = resolve(repo, 'leaf_link.txt');
    const linkedDirPath = resolve(repo, 'linked_dir');
    symlinkSync(extFilePath, leafLinkPath);
    symlinkSync(extDir, linkedDirPath);

    const bytesOk = readSafeFileBytes(validTextPath, { repositoryRoot: repo, maxBytes: 128 });
    assert.equal(bytesOk.status, 'OK');
    assert.equal(bytesOk.bytes?.toString('utf8'), 'hello safe fs');

    const textOk = readSafeUtf8Text(validTextPath, { repositoryRoot: repo, maxBytes: 128 });
    assert.deepEqual(textOk, { status: 'OK', text: 'hello safe fs' });

    const jsonOk = readSafeJson(validJsonPath, { repositoryRoot: repo, maxBytes: 128 });
    assert.deepEqual(jsonOk, { status: 'OK', value: { ok: true, count: 3 } });

    assert.deepEqual(readSafeJson(badJsonPath, { repositoryRoot: repo }), { status: 'INVALID_JSON', value: null });
    assert.deepEqual(readSafeUtf8Text(resolve(repo, 'missing.txt'), { repositoryRoot: repo }), { status: 'MISSING', text: null });
    assert.deepEqual(readSafeFileBytes(resolve(repo, 'missing.txt'), { repositoryRoot: repo }), { status: 'MISSING', bytes: null });
    assert.deepEqual(readSafeJson(resolve(repo, 'missing.json'), { repositoryRoot: repo }), { status: 'MISSING', value: null });

    assert.deepEqual(readSafeFileBytes(bigFilePath, { repositoryRoot: repo, maxBytes: 16 }), { status: 'TOO_LARGE', bytes: null });
    assert.deepEqual(readSafeUtf8Text(bigFilePath, { repositoryRoot: repo, maxBytes: 16 }), { status: 'TOO_LARGE', text: null });
    assert.deepEqual(readSafeJson(bigFilePath, { repositoryRoot: repo, maxBytes: 16 }), { status: 'TOO_LARGE', value: null });

    for (const unsafeTarget of [leafLinkPath, resolve(linkedDirPath, 'secret.txt'), resolve(repo, '../outside.txt'), subDirPath]) {
      assert.equal(readSafeFileBytes(unsafeTarget, { repositoryRoot: repo }).status, 'UNSAFE_PATH');
      assert.equal(readSafeUtf8Text(unsafeTarget, { repositoryRoot: repo }).status, 'UNSAFE_PATH');
      assert.equal(readSafeJson(unsafeTarget, { repositoryRoot: repo }).status, 'UNSAFE_PATH');
    }

    assert.equal(readSafeUtf8Text('', { repositoryRoot: repo }).status, 'UNSAFE_PATH');
    assert.equal(readSafeUtf8Text(/** @type {any} */ (null), { repositoryRoot: repo }).status, 'UNSAFE_PATH');
    assert.equal(readSafeUtf8Text(validTextPath, { repositoryRoot: resolve(repo, 'no-such-root') }).status, 'UNSAFE_PATH');
    assert.equal(readSafeFileBytes(validTextPath, { repositoryRoot: repo, maxBytes: 0 }).status, 'UNSAFE_PATH');
    assert.equal(readSafeJson(validJsonPath, { repositoryRoot: repo, maxBytes: -10 }).status, 'UNSAFE_PATH');
    assert.equal(resolveSafePathInRoot('valid.txt', repo).ok, true);
    assert.equal(defaultMaxSafeReadBytes, 1_048_576);
    assert.equal(defaultMaxDirtyDigestBytes, 4_194_304);
    assert.equal(defaultMaxSkeletonReadBytes, 16_777_216);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('AC-3: ARCHITECTURE.md e project.json respeitam fail-closed nos portões e degradação segura em discovery/status', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac3-'));
  const cfgRepo = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac3-cfg-'));
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac3-ext-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repo, 'src/app.js'), 'export function run() { return 1; }\n');
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileSync(contractPath, [
      '# Contrato',
      '## Escopo',
      '- Ajuste em src/app.js.',
      '## Arquivos',
      '- `src/app.js`',
      '## Casos de prova',
      '- AC-1:',
      '  - Dado: entrada válida',
      '  - Quando: executa run',
      '  - Então: retorna 1',
      '- AC-2:',
      '  - Dado: entrada alternativa',
      '  - Quando: executa run',
      '  - Então: mantém invariante',
    ].join('\n') + '\n');

    // 1. ARCHITECTURE.md ausente -> []
    assert.deepEqual(loadArchitectureRules(repo), []);

    // 2. ARCHITECTURE.md symlink para fora -> fail-closed em loadArchitectureRules/verifyContractMarkdown, degrada em brief/diagnostics
    const extArch = resolve(extDir, 'ARCHITECTURE.md');
    writeFileSync(extArch, '- `SECRET-RULE` [hard] [forbid: eval]: Nunca usar eval.\n');
    symlinkSync(extArch, resolve(repo, 'ARCHITECTURE.md'));

    assert.throws(() => loadArchitectureRules(repo), /unsafe_architecture_file/u);

    const verified = verifyContractMarkdown({ repositoryRoot: repo, contractPath, sourceRoots: ['src'] });
    assert.equal(verified.ok, false);
    assert.ok(verified.errors.some((e) => /ARCHITECTURE\.md/u.test(e)));

    const obs = observeWorkspace(repo, { sourceRoots: ['src'] });
    const brief = buildDemandBrief({ repositoryRoot: repo, intent: 'ajustar run em src/app.js', workspaceObservation: obs });
    assert.deepEqual(brief.architectureRules, []);

    const diag = inspectHarnessDiagnostics(repo);
    assert.deepEqual(diag.hardRules, []);
    assert.ok(diag.warnings.some((w) => /ARCHITECTURE\.md/u.test(w)));

    // 3. ARCHITECTURE.md regular acima de maxBytes -> unsafe_architecture_file
    rmSync(resolve(repo, 'ARCHITECTURE.md'), { force: true });
    writeFileSync(resolve(repo, 'ARCHITECTURE.md'), `- \`BIG-RULE\` [hard]: ${'x'.repeat(200)}\n`);
    assert.throws(() => loadArchitectureRules(repo, { maxBytes: 32 }), /unsafe_architecture_file/u);

    // 4. .harness/config symlinkado contendo project.json -> unsafe_project_config_symlink
    const extCfgDir = resolve(extDir, 'cfg');
    mkdirSync(extCfgDir, { recursive: true });
    writeFileSync(resolve(extCfgDir, 'project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    mkdirSync(resolve(cfgRepo, '.harness'), { recursive: true });
    symlinkSync(extCfgDir, resolve(cfgRepo, '.harness/config'));
    assert.throws(() => loadProjectConfig(cfgRepo), /unsafe_project_config_symlink/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(cfgRepo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

async function assertAncestralSymlinkContractGates(repo1, extDir, validContract) {
  initGitRepo(repo1, { add: null });
  mkdirSync(resolve(repo1, 'src'), { recursive: true });
  writeFileSync(resolve(repo1, 'src/a.js'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo1 });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo1 });
  const head1 = resolveGitHeadSha(repo1);

  const extRuntime = resolve(extDir, 'runtime');
  mkdirSync(extRuntime, { recursive: true });
  writeFileSync(resolve(extRuntime, 'contract.md'), validContract);
  await writeContractVerificationStamp({
    stampPath: resolve(extRuntime, 'contract-verified.json'),
    contractText: validContract, sourceRoots: ['src'], authorizedPaths: ['src/a.js'], baseCommitSha: head1, repositoryRoot: extDir,
  });
  writeFileSync(resolve(extRuntime, 'last-check.json'), JSON.stringify({ schema: 'aegis.check_pass.v1', stateDigest: 'deadbeef' }));

  const extReports = resolve(extDir, 'reports');
  mkdirSync(extReports, { recursive: true });
  writeFileSync(resolve(extReports, 'report.json'), JSON.stringify({
    testResults: [{ name: 'src/a.test.js', assertionResults: [{ fullName: 'AC-1', status: 'passed' }] }],
  }));
  symlinkSync(extReports, resolve(repo1, 'reports'));
  assert.equal(parseStructuredTestReportFile(resolve(repo1, 'reports/report.json'), { repositoryRoot: repo1 }), null);

  for (const mode of ['grandparent', 'parent']) {
    rmSync(resolve(repo1, '.harness'), { recursive: true, force: true });
    if (mode === 'grandparent') symlinkSync(extDir, resolve(repo1, '.harness'));
    else { mkdirSync(resolve(repo1, '.harness'), { recursive: true }); symlinkSync(extRuntime, resolve(repo1, '.harness/runtime')); }
    const paths1 = resolveRuntimePaths(repo1);
    assert.deepEqual(readSafeContractText(paths1.contractMdPath), { status: 'SYMLINK_OR_INVALID', text: null });
    assert.deepEqual(readSafeContractText(paths1.contractMdPath, { repositoryRoot: repo1 }), { status: 'SYMLINK_OR_INVALID', text: null });
    assert.equal(validateContractStamp({ repositoryRoot: repo1, contractPath: paths1.contractMdPath, stampPath: paths1.contractVerifiedPath, sourceRoots: ['src'] }).ok, false);
    const guardRes = evaluateGuardPath({ repositoryRoot: repo1, targetPath: 'src/a.js', contractPath: paths1.contractMdPath, contractVerifiedPath: paths1.contractVerifiedPath, sourceRoots: ['src'] });
    assert.equal(guardRes.allowed, false);
    assert.equal(guardRes.code, 'CONTRACT_UNSAFE');
    assert.equal(hasFreshCheckPassStamp({ repositoryRoot: repo1, contractPath: paths1.contractMdPath, contractVerifiedPath: paths1.contractVerifiedPath, stampPath: paths1.lastCheckPath }), false);
  }
}

async function assertFingerprintLeafSymlinkAndLimit(repo2, validContract) {
  initGitRepo(repo2, { add: null });
  mkdirSync(resolve(repo2, 'src'), { recursive: true });
  mkdirSync(resolve(repo2, '.harness/runtime'), { recursive: true });
  writeFileSync(resolve(repo2, 'src/a.js'), 'export const same = 1;\n');
  writeFileSync(resolve(repo2, 'src/b.js'), 'export const same = 1;\n');
  execFileSync('git', ['add', 'src'], { cwd: repo2 });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo2 });
  const head2 = resolveGitHeadSha(repo2);
  const paths2 = resolveRuntimePaths(repo2);
  writeFileSync(paths2.contractMdPath, validContract);
  await writeContractVerificationStamp({
    stampPath: paths2.contractVerifiedPath, contractText: validContract, sourceRoots: ['src'], authorizedPaths: ['src/a.js'], baseCommitSha: head2, repositoryRoot: repo2,
  });

  const leafLink = resolve(repo2, 'src/leaf_link.js');
  symlinkSync('a.js', leafLink);
  const fpLinkA = computeCheckStateFingerprint({ repositoryRoot: repo2, contractPath: paths2.contractMdPath, contractVerifiedPath: paths2.contractVerifiedPath });
  assert.equal(typeof fpLinkA, 'string');
  rmSync(leafLink, { force: true });
  symlinkSync('b.js', leafLink);
  const fpLinkB = computeCheckStateFingerprint({ repositoryRoot: repo2, contractPath: paths2.contractMdPath, contractVerifiedPath: paths2.contractVerifiedPath });
  assert.equal(typeof fpLinkB, 'string');
  assert.notEqual(fpLinkA, fpLinkB, 'Alvos com conteúdo idêntico devem gerar fingerprints distintos via SYMLINK:<alvo>');

  rmSync(leafLink, { force: true });
  symlinkSync('nonexistent_dangling_target.js', leafLink);
  const fpDangling = computeCheckStateFingerprint({ repositoryRoot: repo2, contractPath: paths2.contractMdPath, contractVerifiedPath: paths2.contractVerifiedPath });
  assert.equal(typeof fpDangling, 'string', 'Symlink folha pendente continua preservando ramo SYMLINK:<alvo>');

  rmSync(leafLink, { force: true });
  writeFileSync(resolve(repo2, 'src/big.txt'), 'Z'.repeat(128));
  assert.equal(typeof computeCheckStateFingerprint({ repositoryRoot: repo2, contractPath: paths2.contractMdPath, contractVerifiedPath: paths2.contractVerifiedPath }), 'string');
  assert.equal(
    computeCheckStateFingerprint({ repositoryRoot: repo2, contractPath: paths2.contractMdPath, contractVerifiedPath: paths2.contractVerifiedPath, maxDirtyBytes: 32 }),
    null,
    'árvore dirty acima de maxDirtyBytes deve falhar fechado',
  );
}

test('AC-4: Portões de contrato, selo, report parser e fingerprint resistem a symlink ancestral e arquivo dirty gigante', async () => {
  const repo1 = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac4-r1-'));
  const repo2 = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac4-r2-'));
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac4-ext-'));
  const validContract = [
    '# Contrato', '## Escopo', '- Atualizar src/a.js.', '## Arquivos', '- `src/a.js`',
    '## Casos de prova',
    '- AC-1:\n  - Dado: valor 1\n  - Quando: chama fn\n  - Então: retorna 1',
    '- AC-2:\n  - Dado: valor 2\n  - Quando: chama fn\n  - Então: retorna 2',
  ].join('\n') + '\n';

  try {
    await assertAncestralSymlinkContractGates(repo1, extDir, validContract);
    await assertFingerprintLeafSymlinkAndLimit(repo2, validContract);
  } finally {
    rmSync(repo1, { recursive: true, force: true });
    rmSync(repo2, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('AC-5: Issue local, cache de skeleton, onboarding, source_evidence e snapshot de exports preservados', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac5-'));
  const extDir = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac5-ext-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, 'src/index.js'), 'export const demo = 1;\n');

    writeFileSync(resolve(extDir, 'issue.md'), '# Issue Externa\nDetalhes\n');
    symlinkSync(extDir, resolve(repo, 'issues_link'));
    await assert.rejects(() => resolveIssueDemand(['issues_link/issue.md'], { repositoryRoot: repo }), /invalid_issue_reference:issues_link\/issue\.md/u);

    writeFileSync(resolve(repo, 'huge_issue.md'), `# Gigante\n${'x'.repeat(maxIssueDemandBytes * 4 + 64)}`);
    await assert.rejects(() => resolveIssueDemand(['huge_issue.md'], { repositoryRoot: repo }), /input_too_large/u);

    writeFileSync(resolve(extDir, 'workspace_skeleton.json'), JSON.stringify({
      sourceSnapshotDigest: 'abc',
      workspaceSkeleton: { schema: 'aegis.workspace_skeleton.v1', files: [] },
    }));
    mkdirSync(resolve(repo, '.harness'), { recursive: true });
    symlinkSync(extDir, resolve(repo, '.harness/runtime'));
    assert.equal(await readCachedSkeleton(resolveRuntimePaths(repo)), null);

    const extPkg = resolve(extDir, 'package.json');
    writeFileSync(extPkg, JSON.stringify({ name: 'leaked-external-secret-pkg', dependencies: { express: '^4.0.0' } }));
    symlinkSync(extPkg, resolve(repo, 'package.json'));
    const initPlan = analyzeProjectForInit(repo);
    assert.deepEqual(initPlan.projectConfig.sourceRoots, ['src']);
    assert.equal(initPlan.architectureMarkdown.includes('leaked-external-secret-pkg'), false);
    assert.equal(initPlan.architectureMarkdown.includes(basename(repo)), true);

    const nestedRepo = mkdtempSync(resolve(tmpdir(), 'aegis-safefs-ac5-nested-'));
    try {
      const extNestedApp = resolve(extDir, 'ext_web');
      mkdirSync(extNestedApp, { recursive: true });
      writeFileSync(resolve(extNestedApp, 'package.json'), JSON.stringify({ name: 'leaked-nested-external-pkg' }));
      mkdirSync(resolve(nestedRepo, 'src'), { recursive: true });
      symlinkSync(extDir, resolve(nestedRepo, 'apps'));
      assert.equal(analyzeProjectForInit(nestedRepo).architectureMarkdown.includes('leaked-nested-external-pkg'), false);
    } finally {
      rmSync(nestedRepo, { recursive: true, force: true });
    }

    const obs = observeWorkspace(repo, { sourceRoots: ['src'] });
    const extSource = resolve(extDir, 'evil.js');
    writeFileSync(extSource, 'export const demo = 1;\n');
    rmSync(resolve(repo, 'src/index.js'), { force: true });
    symlinkSync(extSource, resolve(repo, 'src/index.js'));
    assert.throws(() => buildSourceEvidence(repo, { intent: 'demo', discovery: obs.discovery }), /semantic_source_changed:src\/index\.js/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
  }
});

test('AC-5b: Snapshot de exports públicos dos módulos centrais preservado', () => {
  assert.deepEqual(Object.keys(workspaceObserverModule).sort(), [
    'captureDemand', 'discoverWorkspace', 'extractTestFileStem', 'hasRootLayoutCode', 'hasSymlinkComponent',
    'ignoredDirectoryNames', 'inspectWorkspaceFreshness', 'isEditableProductPath', 'isInsideProductRoots', 'isPathCovered',
    'isProductTestPath', 'isProtectedPath', 'isScopeIgnoredPath', 'loadProjectConfig', 'maxDemandBytes',
    'maxIssueDemandBytes', 'normalizeAllowPaths', 'normalizeRepoRelativePath', 'observeWorkspace', 'readCachedSkeleton',
    'resolveRuntimePaths', 'resolveSourceRoots', 'sourceRootsLabel', 'splitRootRelativePath', 'writeFileAtomic',
  ]);
  assert.deepEqual(Object.keys(contractVerifierModule).sort(), [
    'buildContractSealFlow', 'buildVerifyContractOutcome',
    'clearContractVerificationStamp', 'computeContractDigest', 'computeContractSemanticDigest', 'countContractScenarios', 'evaluateEffectiveContractRisk',
    'extractAuthorizedPaths', 'extractContractRisk', 'extractContractSemantics', 'extractScenarioIds', 'independentReviewError', 'readContractVerificationStamp',
    'readReviewStamp', 'readSafeContractText', 'resolveGitHeadSha',
    'validateContractContinuity', 'validateContractStamp', 'validateReviewStamp',
    'verifyContractMarkdown', 'writeContractVerificationStamp', 'writeReviewStamp',
  ]);
  assert.deepEqual(Object.keys(productCheckerModule).sort(), [
    'clearCheckPassStamp', 'collectReviewDeltaPacket', 'computeCheckStateFingerprint', 'describeLocalNodeRuntime',
    'evaluateFreshCheckPassStamp',
    'formatCheckReport', 'formatProjectAuditSummary', 'hasFreshCheckPassStamp', 'listDirtyPathsOutsideProduct',
    'readFreshScenarioTrace', 'runProductCheck', 'runProjectAudit', 'testStepTimeoutMs', 'verifyStagedCheckPass', 'writeCheckPassStamp',
  ]);
  assert.deepEqual(Object.keys(projectOnboardingModule).sort(), ['analyzeProjectForInit', 'inspectHarnessDiagnostics', 'writeInitArtifacts']);
  assert.deepEqual(Object.keys(briefRendererModule).sort(), ['BRIEF_JSON_BYTE_LIMIT', 'buildDemandBrief', 'projectBriefJson', 'renderBriefMarkdown']);
  assert.deepEqual(Object.keys(sourceEvidenceModule).sort(), [
    'buildSourceEvidence', 'buildSymbolsByPath', 'discoveryStopwords', 'hasDeclaredExclusion', 'isEntrypointPath', 'isFallbackOnlyEvidence',
    'prioritizeWorkspaceSkeleton', 'pythonImportBases', 'resolveDiscoveryScope', 'resolveDiscoverySourceRoots', 'sourceEvidenceByteLimit', 'stripDeclaredExclusionClauses', 'stripDiacritics',
  ]);
  assert.deepEqual(Object.keys(safeFsModule).sort(), [
    'defaultMaxDirtyDigestBytes', 'defaultMaxSafeReadBytes', 'defaultMaxSkeletonReadBytes',
    'readSafeFileBytes', 'readSafeJson', 'readSafeUtf8Text', 'removeSafePath',
    'resolveSafePathInRoot', 'writeFileAtomicSafe', 'writeFileAtomicSafeSync', 'writeFilesOrderedSafeSync',
  ]);
});
