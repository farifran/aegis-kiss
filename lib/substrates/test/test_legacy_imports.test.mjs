import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { injectBrief } from '../../lib/brief_injection.mjs';
import { buildDemandBrief, renderBriefMarkdown } from '../../lib/brief_renderer.mjs';
import { buildContractSealFlow, validateContractContinuity, validateReviewStamp, writeContractVerificationStamp } from '../../lib/contract_verifier.mjs';
import {
  detectHookDialect,
  extractHookPromptText,
  formatContextResponse,
  formatPreToolUseResponse,
  formatStopResponse,
  isReadOnlyHookTool,
  normalizeHookEventName,
  resolveHookRepoRoot,
  runStopCheck,
  shouldInjectPreInvocation,
  shouldSkipStopHook,
  stopCheckMaxBufferBytes,
  stopCheckTimeoutMs,
  stopHookTimeoutSeconds,
} from '../../lib/hook_runtime.mjs';
import { runProductCheck, testStepTimeoutMs } from '../../lib/product_checker.mjs';
import { analyzeProjectForInit, inspectHarnessDiagnostics, writeInitArtifacts } from '../../lib/project_onboarding.mjs';
import { defaultMaxSafeReadBytes, writeFileAtomicSafeSync } from '../../lib/safe_fs.mjs';
import { buildSourceEvidence } from '../../lib/source_evidence.mjs';
import { resolveSpawnInvocation } from '../../lib/spawn_command.mjs';
import { observeWorkspace } from '../../lib/workspace_observer.mjs';
import { contractData, humanEnvFor, initGitRepo, runAegisCli, writeContractFixture } from './_helpers.mjs';

const rootDir = resolve(import.meta.dirname, '../../..');

test('AC-1 regras universais da legacy bloqueiam async forEach, NaN, mixed-then, async executor, bracket-private e useless-catch', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-legacy-lint-'));
  try {
    cpSync(resolve(rootDir, 'eslint.config.js'), resolve(dir, 'eslint.config.js'));
    symlinkSync(resolve(rootDir, 'node_modules'), resolve(dir, 'node_modules'), 'dir');
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'legacy-lint', type: 'module' }));
    writeFileSync(resolve(dir, 'src/bad.mjs'), [
      'export async function bad(xs, p, o, v) {',
      '  xs.forEach(async (x) => { await x; });',
      '  if (v === NaN) return 1;',
      '  p.then(() => 1, () => 2);',
      '  const q = new Promise(async () => {});',
      "  const hidden = o['#secret'];",
      '  try { await q; } catch (e) { throw e; }',
      '  return hidden;',
      '}',
      '',
    ].join('\n'));
    const eslintInvocation = resolveSpawnInvocation(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], { cwd: dir });
    const res = spawnSync(eslintInvocation.command, eslintInvocation.args, {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.notEqual(res.status, 0, `eslint deveria falhar: ${res.stdout}${res.stderr}`);
    for (const marker of ['Async callback in forEach', 'use-isnan', 'Mixed then', 'no-async-promise-executor', 'Bracket access', 'no-useless-catch']) {
      assert.ok(res.stdout.includes(marker), `esperado ${marker} em: ${res.stdout}`);
    }
    writeFileSync(resolve(dir, 'src/bad.mjs'), 'export function ok(v) { return Number.isNaN(v) ? 0 : v; }\n');
    const cleanInvocation = resolveSpawnInvocation(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], { cwd: dir });
    const clean = spawnSync(cleanInvocation.command, cleanInvocation.args, {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.equal(clean.status, 0, `eslint limpo deveria passar: ${clean.stdout}${clean.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-2 aegis report resume HEAD e carimbos sem inventar correspondência', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-report-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    writeFileSync(resolve(dir, 'a.txt'), 'x\n');
    git(['add', 'a.txt']);
    git(['commit', '-qm', 'feat: exemplo']);
    mkdirSync(resolve(dir, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(dir, '.harness/runtime/last-check.json'), JSON.stringify({
      schema: 'aegis.check_pass.v2', stateDigest: 'a'.repeat(64),
      scenarioTrace: [{ id: 'AC-1', status: 'passed', file: 'src/a.test.mjs', title: 'AC-1 funciona' }],
    }));
    writeFileSync(resolve(dir, '.harness/runtime/contract-review.json'), JSON.stringify({
      verdict: 'PASS', reviewerId: 'externo-1', reviewDigest: 'b'.repeat(64),
    }));
    const res = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.head.subject, 'feat: exemplo');
    assert.deepEqual(report.head.files, ['a.txt']);
    assert.equal(report.lastCheck.scenarioTrace[0].id, 'AC-1');
    assert.equal(report.review.reviewerId, 'externo-1');
    const text = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report'], { cwd: dir, encoding: 'utf8' });
    assert.ok(text.stdout.includes('não afirma correspondência com o HEAD'), text.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3 check --targeted roda só testes afetados e declara os pulados', async () => {
  const { runProductCheck } = await import('../../lib/product_checker.mjs');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-targeted-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'targeted', type: 'module' }));
    writeFileSync(resolve(dir, 'src/mod.mjs'), 'export const value = 1;\n');
    writeFileSync(resolve(dir, 'src/mod.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from './mod.mjs';\ntest('mod value', () => assert.equal(value, 2));\n");
    writeFileSync(resolve(dir, 'src/other.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('other quebra', () => assert.equal(1, 2));\n");
    git(['add', '-A']);
    git(['commit', '-qm', 'baseline']);
    writeFileSync(resolve(dir, 'src/mod.mjs'), 'export const value = 2;\n');
    const report = runProductCheck({
      repositoryRoot: dir,
      contractPath: resolve(dir, '.harness/runtime/contract.md'),
      allowPaths: ['src/mod.mjs'],
      targeted: true,
    });
    assert.equal(report.ok, true, JSON.stringify(report.results));
    assert.ok(report.warnings.some((w) => w.includes('--targeted') && w.includes('src/other.test.mjs')), report.warnings.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4 reviewer externo opcional devolve identidade e digest sem expor chave', async () => {
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-reviewer-'));
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      assert.ok(req.headers.authorization === 'Bearer segredo-de-teste');
      assert.ok(body.includes('AC-1'));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'PASS\ncontrato falsificável' } }] }));
    });
  });
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    writeFileSync(resolve(dir, 'contract.md'), '# Contrato\n- AC-1 dado x então y\n');
    const res = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [resolve(rootDir, 'tools/external-reviewer.mjs'), '--contract', resolve(dir, 'contract.md')], {
        env: {
          ...process.env,
          AEGIS_REVIEWER_BASE_URL: `http://127.0.0.1:${port}/v1`,
          AEGIS_REVIEWER_MODEL: 'modelo-teste',
          AEGIS_REVIEWER_API_KEY: 'segredo-de-teste',
          AEGIS_REVIEWER_ID: 'externo-1',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', rejectPromise);
      child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stdout.includes('segredo-de-teste') && !res.stderr.includes('segredo-de-teste'));
    const out = JSON.parse(res.stdout);
    assert.equal(out.verdict, 'PASS');
    assert.equal(out.reviewerId, 'externo-1');
    assert.match(out.reviewDigest, /^[0-9a-f]{64}$/u);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1: aegis report ignora GIT_DIR e GIT_WORK_TREE herdados via runGitCommand sanitizado', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-report-sanitized-env-'));
  const nonGit = mkdtempSync(resolve(tmpdir(), 'aegis-report-non-git-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@aegis.local']);
    git(['config', 'user.name', 'Aegis Test']);
    writeFileSync(resolve(repo, 'a.txt'), 'ok\n');
    git(['add', 'a.txt']);
    git(['commit', '-qm', 'feat: baseline']);
    const expectedHead = git(['rev-parse', 'HEAD']).stdout.trim();
    assert.match(expectedHead, /^[0-9a-f]{40}$/u);

    const pollutedEnv = { ...process.env, GIT_DIR: '/nonexistent', GIT_WORK_TREE: '/nonexistent' };
    const res = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], {
      cwd: repo,
      encoding: 'utf8',
      env: pollutedEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.head?.sha, expectedHead);
    assert.deepEqual(report.head?.files, ['a.txt']);
    assert.equal(report.workingTreeClean, true);

    const outside = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), 'report', '--json'], {
      cwd: nonGit,
      encoding: 'utf8',
    });
    assert.equal(outside.status, 0, outside.stderr);
    const outsideReport = JSON.parse(outside.stdout);
    assert.equal(outsideReport.head, null);
    assert.equal(outsideReport.workingTreeClean, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test('AC-1: resolveHookRepoRoot resolve pacote instalado, symlink, shim .agents e dogfooding sem depender de FS', () => {
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: {},
      cwd: '/work/consumer/node_modules/@farifran/aegis',
      payload: null,
    }),
    resolve('/work/consumer'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/dev/aegis-source',
      entryScriptPath: '/work/consumer/node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/tmp/unrelated',
    }),
    resolve('/work/consumer'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/dev/aegis-source',
      entryScriptPath: '/work/consumer/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/work/consumer/.agents',
    }),
    resolve('/work/consumer'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: { CLAUDE_PROJECT_DIR: '/work/claude-app' },
      payload: { workspace_roots: ['/work/other'] },
    }),
    resolve('/work/claude-app'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: {},
      payload: { workspace_roots: ['', '  ', '/work/cursor-app'] },
    }),
    resolve('/work/cursor-app'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: { AEGIS_ROOT: '/work/explicit-root', CLAUDE_PROJECT_DIR: '/work/claude-app' },
    }),
    resolve('/work/explicit-root'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/usr/local/lib/node_modules/@farifran/aegis',
      env: {},
      payload: { cwd: '/work/global-consumer/.agents' },
    }),
    resolve('/work/global-consumer'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: {},
      payload: { cwd: '/work/consumer/packages/web' },
    }),
    resolve('/work/consumer'),
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/aegis-repo',
      entryScriptPath: '/work/aegis-repo/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/tmp/unrelated',
    }),
    resolve('/work/aegis-repo'),
  );
});

test('AC-2: detectHookDialect, shouldSkipStopHook, isReadOnlyHookTool e formatadores preservam protocolos Antigravity, Claude e Cursor', () => {
  assert.equal(detectHookDialect({ hookEventName: 'PreToolUse' }), 'antigravity');
  assert.equal(detectHookDialect({ hook_event_name: 'PreToolUse', tool_name: 'Write' }), 'claude');
  assert.equal(detectHookDialect({ hook_event_name: 'PreCompact' }), 'claude');
  assert.equal(detectHookDialect({ hook_event_name: 'preToolUse', tool_name: 'Write' }), 'cursor');
  assert.equal(detectHookDialect({ hook_event_name: 'beforeSubmitPrompt', workspace_roots: ['/app'] }), 'cursor');
  assert.equal(detectHookDialect({ hook_event_name: 'preCompact' }), 'cursor');
  assert.equal(detectHookDialect(null), 'antigravity');

  assert.equal(shouldSkipStopHook({ hook_event_name: 'Stop', stop_hook_active: false }), false);
  assert.equal(shouldSkipStopHook({ hook_event_name: 'Stop', stop_hook_active: true }), true);
  assert.equal(shouldSkipStopHook({ hook_event_name: 'stop', status: 'completed', loop_count: 0 }), false);
  assert.equal(shouldSkipStopHook({ hook_event_name: 'stop', status: 'aborted', loop_count: 0 }), true);
  assert.equal(shouldSkipStopHook({ hook_event_name: 'stop', status: 'completed', loop_count: 1 }), true);
  assert.equal(shouldSkipStopHook({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', executionNum: 0 }), false);
  assert.equal(shouldSkipStopHook({ hookEventName: 'Stop', continuationActive: true, executionNum: 0 }), true);
  assert.equal(shouldSkipStopHook({ hookEventName: 'Stop', terminationReason: 'USER_CANCELLED' }), true);
  assert.equal(shouldSkipStopHook({ loop_count: Number.NaN, executionNum: Number.NEGATIVE_INFINITY }), false);
  assert.equal(shouldSkipStopHook({ loop_count: Number.POSITIVE_INFINITY }), true);
  assert.equal(shouldSkipStopHook(null), false);

  assert.equal(isReadOnlyHookTool('Read'), true);
  assert.equal(isReadOnlyHookTool('Grep'), true);
  assert.equal(isReadOnlyHookTool('read_file'), true);
  assert.equal(isReadOnlyHookTool('Write'), false);
  assert.equal(isReadOnlyHookTool('edit_file'), false);
  assert.equal(isReadOnlyHookTool(''), false);
  assert.equal(isReadOnlyHookTool(null), false);

  const agAllow = formatPreToolUseResponse('antigravity', { allowed: true });
  const agDeny = formatPreToolUseResponse('antigravity', { allowed: false, reason: 'bloqueado' });
  assert.deepEqual(Object.keys(agAllow), ['decision']);
  assert.deepEqual(agAllow, { decision: 'allow' });
  assert.deepEqual(Object.keys(agDeny).sort(), ['decision', 'reason']);
  assert.deepEqual(agDeny, { decision: 'deny', reason: 'bloqueado' });

  assert.deepEqual(formatPreToolUseResponse('claude', { allowed: true }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
  });
  assert.deepEqual(formatPreToolUseResponse('claude', { allowed: false, reason: 'negado' }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'negado' },
  });
  assert.deepEqual(formatPreToolUseResponse('cursor', { allowed: true }), { permission: 'allow' });
  assert.deepEqual(formatPreToolUseResponse('cursor', { allowed: false, reason: 'negado' }), {
    permission: 'deny', user_message: 'negado', agent_message: 'negado',
  });

  assert.deepEqual(formatStopResponse('antigravity', { reason: '' }), {});
  assert.deepEqual(formatStopResponse('antigravity', { reason: 'falhou' }), { decision: 'continue', reason: 'falhou' });
  assert.deepEqual(formatStopResponse('claude', { reason: 'falhou' }), { decision: 'block', reason: 'falhou' });
  assert.deepEqual(formatStopResponse('cursor', { reason: 'falhou' }), { followup_message: 'falhou' });

  assert.deepEqual(formatContextResponse('antigravity', 'PreInvocation', ''), {});
  assert.deepEqual(formatContextResponse('antigravity', 'PreInvocation', 'brief'), {
    injectSteps: [{ systemMessage: { systemMessage: 'brief' } }],
  });
  assert.deepEqual(formatContextResponse('claude', 'UserPromptSubmit', 'brief'), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'brief' },
  });
  assert.deepEqual(formatContextResponse('claude', 'PreCompact', 'ctx'), { systemMessage: 'ctx' });
  assert.deepEqual(formatContextResponse('cursor', 'UserPromptSubmit', null), { continue: true });
  assert.deepEqual(formatContextResponse('cursor', 'UserPromptSubmit', 'brief'), { continue: true });
  assert.deepEqual(formatContextResponse('cursor', 'PreCompact', 'ctx'), {});
  assert.ok(Number.isFinite(stopCheckTimeoutMs) && stopCheckTimeoutMs > 0);
  assert.ok(Number.isFinite(stopCheckMaxBufferBytes) && stopCheckMaxBufferBytes >= 1024 * 1024);
});

test('AC-3: injectBrief resolve aegis_cli.mjs relativo ao pacote mesmo sem lib/ no repositório consumidor', () => {
  const consumerRepo = mkdtempSync(resolve(tmpdir(), 'aegis-consumer-brief-'));
  try {
    mkdirSync(resolve(consumerRepo, 'src'), { recursive: true });
    mkdirSync(resolve(consumerRepo, '.harness/config'), { recursive: true });
    writeFileSync(resolve(consumerRepo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
    writeFileSync(
      resolve(consumerRepo, 'src/billing_discount.mjs'),
      'export function calculateBillingDiscount(subtotal, rate) { return subtotal * rate; }\n',
    );
    assert.equal(existsSync(resolve(consumerRepo, 'lib')), false);
    assert.equal(injectBrief(consumerRepo, '/compact'), null);
    assert.equal(injectBrief(consumerRepo, ''), null);

    const brief = injectBrief(consumerRepo, 'ajustar calculateBillingDiscount para validar taxa');
    assert.ok(typeof brief === 'string' && brief.includes('src/billing_discount.mjs'), String(brief));
    assert.equal(injectBrief(consumerRepo, 'ajustar calculateBillingDiscount para validar taxa'), null);
  } finally {
    rmSync(consumerRepo, { recursive: true, force: true });
  }
});

function createBriefConsumerRepo(prefix) {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(dir, 'src'), { recursive: true });
  mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
  writeFileSync(resolve(dir, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(
    resolve(dir, 'src/billing_discount.mjs'),
    'export function calculateBillingDiscount(subtotal, rate) { return subtotal * rate; }\n',
  );
  return dir;
}

test('AC-1: writeFileAtomicSafeSync bloqueia symlink de folha/ancestral, diretório e escape fora da raiz', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-safe-sync-repo-'));
  const outside = mkdtempSync(resolve(tmpdir(), 'aegis-safe-sync-out-'));
  try {
    const insideSentinel = resolve(repo, 'sentinel-inside.txt');
    const outsideSentinel = resolve(outside, 'sentinel-outside.txt');
    writeFileSync(insideSentinel, 'INSIDE_OK\n');
    writeFileSync(outsideSentinel, 'OUTSIDE_OK\n');

    mkdirSync(resolve(repo, '.harness/runtime/target-dir'), { recursive: true });
    symlinkSync(insideSentinel, resolve(repo, '.harness/runtime/leaf-link.json'));
    symlinkSync(outside, resolve(repo, '.harness/linked-dir'), 'dir');

    assert.throws(
      () => writeFileAtomicSafeSync(resolve(repo, '.harness/runtime/leaf-link.json'), 'evil', { repositoryRoot: repo }),
      /unsafe_write_path:symlink_leaf/u,
    );
    assert.throws(
      () => writeFileAtomicSafeSync(resolve(repo, '.harness/runtime/leaf-link.json'), 'evil', {
        repositoryRoot: repo,
        unsafeError: 'custom_unsafe_error',
      }),
      /^Error: custom_unsafe_error$/u,
    );
    assert.equal(readFileSync(insideSentinel, 'utf8'), 'INSIDE_OK\n');

    assert.throws(
      () => writeFileAtomicSafeSync(resolve(repo, '.harness/linked-dir/escape.json'), 'evil', { repositoryRoot: repo }),
      /unsafe_write_path:symlink_ancestor/u,
    );
    assert.equal(existsSync(resolve(outside, 'escape.json')), false);

    assert.throws(
      () => writeFileAtomicSafeSync(outsideSentinel, 'evil', { repositoryRoot: repo }),
      /unsafe_write_path:outside_repository_root/u,
    );
    assert.equal(readFileSync(outsideSentinel, 'utf8'), 'OUTSIDE_OK\n');

    assert.throws(
      () => writeFileAtomicSafeSync(resolve(repo, '.harness/runtime/target-dir'), 'evil', { repositoryRoot: repo }),
      /unsafe_write_path:target_is_directory/u,
    );
    assert.throws(
      () => writeFileAtomicSafeSync(repo, 'evil', { repositoryRoot: repo }),
      /unsafe_write_path:root_target/u,
    );

    const validTarget = resolve(repo, '.harness/runtime/sub/valid.json');
    writeFileAtomicSafeSync(validTarget, '{"ok":true}\n', { repositoryRoot: repo });
    assert.equal(readFileSync(validTarget, 'utf8'), '{"ok":true}\n');
    const leftover = readdirSync(resolve(repo, '.harness/runtime/sub')).filter((n) => n.startsWith('.aegis-write-'));
    assert.deepEqual(leftover, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('AC-2: injectBrief falha aberto sem sobrescrever alvo quando brief-injected.json, .harness/runtime ou brief.md é symlink', () => {
  const prompt = 'ajustar calculateBillingDiscount para validar taxa negativa';

  // (a) brief-injected.json symlink para sentinela
  const repoLeaf = createBriefConsumerRepo('aegis-brief-leaf-');
  const sentinelLeaf = resolve(repoLeaf, 'sentinel-dedupe.txt');
  // (b) .harness/runtime symlink para diretório externo
  const repoAncestor = createBriefConsumerRepo('aegis-brief-anc-');
  const extRuntime = mkdtempSync(resolve(tmpdir(), 'aegis-brief-ext-'));
  // (c) brief.md symlink para sentinela
  const repoBrief = createBriefConsumerRepo('aegis-brief-md-');
  const sentinelBrief = resolve(repoBrief, 'sentinel-brief.txt');
  // (d) brief-injected.json acima do teto seguro
  const repoLarge = createBriefConsumerRepo('aegis-brief-large-');
  try {
    mkdirSync(resolve(repoLeaf, '.harness/runtime'), { recursive: true });
    writeFileSync(sentinelLeaf, 'SENTINEL_DEDUPE\n');
    symlinkSync(sentinelLeaf, resolve(repoLeaf, '.harness/runtime/brief-injected.json'));
    assert.equal(injectBrief(repoLeaf, prompt), null);
    assert.equal(readFileSync(sentinelLeaf, 'utf8'), 'SENTINEL_DEDUPE\n');

    symlinkSync(extRuntime, resolve(repoAncestor, '.harness/runtime'), 'dir');
    assert.equal(injectBrief(repoAncestor, prompt), null);
    assert.deepEqual(readdirSync(extRuntime), []);

    mkdirSync(resolve(repoBrief, '.harness/runtime'), { recursive: true });
    writeFileSync(sentinelBrief, 'SENTINEL_BRIEF\n');
    symlinkSync(sentinelBrief, resolve(repoBrief, '.harness/runtime/brief.md'));
    assert.equal(injectBrief(repoBrief, prompt), null);
    assert.equal(readFileSync(sentinelBrief, 'utf8'), 'SENTINEL_BRIEF\n');

    mkdirSync(resolve(repoLarge, '.harness/runtime'), { recursive: true });
    const largePath = resolve(repoLarge, '.harness/runtime/brief-injected.json');
    const oversized = 'x'.repeat(defaultMaxSafeReadBytes + 16);
    writeFileSync(largePath, oversized);
    assert.equal(injectBrief(repoLarge, prompt), null);
    assert.equal(readFileSync(largePath, 'utf8').length, oversized.length);
  } finally {
    rmSync(repoLeaf, { recursive: true, force: true });
    rmSync(repoAncestor, { recursive: true, force: true });
    rmSync(extRuntime, { recursive: true, force: true });
    rmSync(repoBrief, { recursive: true, force: true });
    rmSync(repoLarge, { recursive: true, force: true });
  }
});

test('AC-3: injectBrief preserva deduplicação e recuperação de JSON inválido no caminho normal', () => {
  const repo = createBriefConsumerRepo('aegis-brief-dedupe-');
  try {
    const runtimeDir = resolve(repo, '.harness/runtime');
    const dedupePath = resolve(runtimeDir, 'brief-injected.json');
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(dedupePath, '{json-corrompido');

    const promptA = 'ajustar calculateBillingDiscount para validar taxa negativa';
    const first = injectBrief(repo, promptA);
    assert.ok(typeof first === 'string' && first.includes('src/billing_discount.mjs'), String(first));

    const firstRecord = JSON.parse(readFileSync(dedupePath, 'utf8'));
    assert.match(firstRecord.hash, /^[0-9a-f]{64}$/u);
    assert.deepEqual(readdirSync(runtimeDir).filter((n) => n.startsWith('.aegis-write-')), []);

    assert.equal(injectBrief(repo, promptA), null);

    const promptB = 'adicionar arredondamento em calculateBillingDiscount';
    const second = injectBrief(repo, promptB);
    assert.ok(typeof second === 'string' && second.includes('src/billing_discount.mjs'), String(second));
    const secondRecord = JSON.parse(readFileSync(dedupePath, 'utf8'));
    assert.match(secondRecord.hash, /^[0-9a-f]{64}$/u);
    assert.notEqual(secondRecord.hash, firstRecord.hash);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function installAegisPackageSnapshot(targetPkgDir) {
  mkdirSync(resolve(targetPkgDir, '.opencode/plugins'), { recursive: true });
  cpSync(resolve(rootDir, 'package.json'), resolve(targetPkgDir, 'package.json'));
  cpSync(
    resolve(rootDir, '.opencode/plugins/aegis-brief.mjs'),
    resolve(targetPkgDir, '.opencode/plugins/aegis-brief.mjs'),
  );
  cpSync(resolve(rootDir, 'lib'), resolve(targetPkgDir, 'lib'), {
    recursive: true,
    filter: (src) => !src.includes('/substrates/test') && !src.includes('\\substrates\\test'),
  });
}

function writeOpenCodePluginShim(consumerDir) {
  const shimPath = resolve(consumerDir, '.opencode/plugins/aegis-brief.mjs');
  mkdirSync(resolve(consumerDir, '.opencode/plugins'), { recursive: true });
  writeFileSync(
    shimPath,
    "// Shim gerado por `aegis init`: o plugin real vive no pacote instalado.\nexport { AegisBriefPlugin, default } from '../../node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs';\n",
  );
  return shimPath;
}

test('AC-1: plugin OpenCode instalado resolve raiz do consumidor (V1/V2, sem directory, symlink + worktree e AEGIS_ROOT) sem gravar em node_modules', async () => {
  const consumer = createBriefConsumerRepo('aegis-opencode-copy-');
  const consumerNoDir = createBriefConsumerRepo('aegis-opencode-nodir-');
  const consumerSym = createBriefConsumerRepo('aegis-opencode-sym-');
  const pkgStore = mkdtempSync(resolve(tmpdir(), 'aegis-opencode-pkgstore-'));
  const overrideTarget = createBriefConsumerRepo('aegis-opencode-override-');
  const hadAegisRoot = Object.hasOwn(process.env, 'AEGIS_ROOT');
  const prevAegisRoot = process.env['AEGIS_ROOT'];
  try {
    Reflect.deleteProperty(process.env, 'AEGIS_ROOT');
    writeFileSync(
      resolve(overrideTarget, 'src/override_marker.mjs'),
      'export function runOverrideMarker(value) { return value + 1; }\n',
    );

    const copyPkgDir = resolve(consumer, 'node_modules/@farifran/aegis');
    installAegisPackageSnapshot(copyPkgDir);
    const copyShimPath = writeOpenCodePluginShim(consumer);

    const noDirPkgDir = resolve(consumerNoDir, 'node_modules/@farifran/aegis');
    installAegisPackageSnapshot(noDirPkgDir);
    const noDirShimPath = writeOpenCodePluginShim(consumerNoDir);

    installAegisPackageSnapshot(pkgStore);
    mkdirSync(resolve(consumerSym, 'node_modules/@farifran'), { recursive: true });
    symlinkSync(pkgStore, resolve(consumerSym, 'node_modules/@farifran/aegis'), 'dir');
    const symShimPath = writeOpenCodePluginShim(consumerSym);

    // (a) Pacote copiado: V1 com directory + V2 com dedupe e novo prompt
    const copyMod = await import(pathToFileURL(copyShimPath).href);
    const v1 = await copyMod.AegisBriefPlugin({ directory: consumer });
    const promptA = 'ajustar calculateBillingDiscount para validar taxa negativa';
    const v1Out = { parts: [{ type: 'text', text: promptA }] };
    await v1['chat.message']({}, v1Out);
    assert.equal(v1Out.parts.length, 2);
    assert.equal(v1Out.parts[1].synthetic, true);
    assert.ok(v1Out.parts[1].text.includes('src/billing_discount.mjs'), v1Out.parts[1].text);
    assert.equal(v1Out.parts[1].text.includes('lib/lib/'), false);
    assert.equal(existsSync(resolve(consumer, '.harness/runtime/brief.md')), true);
    assert.equal(existsSync(resolve(consumer, '.harness/runtime/brief-injected.json')), true);
    assert.equal(existsSync(resolve(copyPkgDir, '.harness/runtime')), false);

    let v2Handler = null;
    await copyMod.default.setup({
      location: { directory: consumer },
      session: {
        hook(name, fn) {
          assert.equal(name, 'prompt');
          v2Handler = fn;
        },
      },
    });
    assert.equal(typeof v2Handler, 'function');
    const dedupedEvent = { prompt: { text: promptA } };
    v2Handler(dedupedEvent);
    assert.equal(dedupedEvent.prompt.text, promptA);

    const promptB = 'adicionar arredondamento em calculateBillingDiscount';
    const freshEvent = { prompt: { text: promptB } };
    v2Handler(freshEvent);
    assert.ok(freshEvent.prompt.text.includes('src/billing_discount.mjs'), freshEvent.prompt.text);
    assert.equal(existsSync(resolve(copyPkgDir, '.harness/runtime')), false);

    // (b) Pacote copiado sem directory: fallback ancora no consumidor antes de node_modules
    const noDirMod = await import(pathToFileURL(noDirShimPath).href);
    const v1NoDir = await noDirMod.AegisBriefPlugin({});
    const noDirOut = { parts: [{ type: 'text', text: promptA }] };
    await v1NoDir['chat.message']({}, noDirOut);
    assert.equal(noDirOut.parts.length, 2);
    assert.ok(noDirOut.parts[1].text.includes('src/billing_discount.mjs'), noDirOut.parts[1].text);
    assert.equal(existsSync(resolve(consumerNoDir, '.harness/runtime/brief.md')), true);
    assert.equal(existsSync(resolve(noDirPkgDir, '.harness/runtime')), false);

    // (c) Pacote symlinkado com worktree (ex.: pnpm/store externo)
    const symMod = await import(pathToFileURL(symShimPath).href);
    const v1Sym = await symMod.AegisBriefPlugin({ worktree: consumerSym });
    const symOut = { parts: [{ type: 'text', text: promptA }] };
    await v1Sym['chat.message']({}, symOut);
    assert.equal(symOut.parts.length, 2);
    assert.ok(symOut.parts[1].text.includes('src/billing_discount.mjs'), symOut.parts[1].text);
    assert.equal(existsSync(resolve(consumerSym, '.harness/runtime/brief.md')), true);
    assert.equal(existsSync(resolve(pkgStore, '.harness/runtime')), false);

    // (d) Override explícito via AEGIS_ROOT tem precedência sobre directory
    process.env['AEGIS_ROOT'] = overrideTarget;
    const v1Override = await copyMod.AegisBriefPlugin({ directory: consumer });
    const overrideOut = { parts: [{ type: 'text', text: 'ajustar runOverrideMarker para rejeitar NaN' }] };
    await v1Override['chat.message']({}, overrideOut);
    assert.equal(overrideOut.parts.length, 2);
    assert.ok(overrideOut.parts[1].text.includes('src/override_marker.mjs'), overrideOut.parts[1].text);
    assert.equal(existsSync(resolve(overrideTarget, '.harness/runtime/brief.md')), true);
    assert.equal(existsSync(resolve(copyPkgDir, '.harness/runtime')), false);
  } finally {
    if (hadAegisRoot && prevAegisRoot !== undefined) process.env['AEGIS_ROOT'] = prevAegisRoot;
    else Reflect.deleteProperty(process.env, 'AEGIS_ROOT');
    rmSync(consumer, { recursive: true, force: true });
    rmSync(consumerNoDir, { recursive: true, force: true });
    rmSync(consumerSym, { recursive: true, force: true });
    rmSync(pkgStore, { recursive: true, force: true });
    rmSync(overrideTarget, { recursive: true, force: true });
  }
});

test('AC-2: runStopCheck retorna CHECK_TIMEOUT acionável em subprocesso lento e trata falhas/fronteiras', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-stop-check-'));
  const hadSecret = Object.hasOwn(process.env, 'ANTHROPIC_API_KEY');
  const prevSecret = process.env['ANTHROPIC_API_KEY'];
  const hadNodeOpts = Object.hasOwn(process.env, 'NODE_OPTIONS');
  const prevNodeOpts = process.env['NODE_OPTIONS'];
  try {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test-secret';
    process.env['NODE_OPTIONS'] = '--title=aegis-test-forbidden';

    const slowCli = resolve(dir, 'slow_cli.mjs');
    const failJsonCli = resolve(dir, 'fail_json_cli.mjs');
    const okEnvCli = resolve(dir, 'ok_env_cli.mjs');
    const envDumpPath = resolve(dir, 'env-dump.json');

    writeFileSync(slowCli, 'setTimeout(() => {}, 10_000);\n');
    writeFileSync(
      failJsonCli,
      [
        'process.stdout.write(JSON.stringify({',
        '  results: [{',
        '    name: "tests",',
        '    ok: false,',
        '    code: "TESTS_FAILED",',
        '    summary: "1 teste falhou",',
        '    details: ["AC-9 quebrou"],',
        '    fixHint: "Corrija AC-9 e rode novamente.",',
        '  }],',
        '}));',
        'process.exit(1);',
        '',
      ].join('\n'),
    );
    writeFileSync(
      okEnvCli,
      [
        'import { writeFileSync } from "node:fs";',
        'import { resolve } from "node:path";',
        'writeFileSync(resolve(process.cwd(), "env-dump.json"), JSON.stringify(process.env));',
        '',
      ].join('\n'),
    );

    // (a) Subprocesso lento estoura timeout curto e retorna CHECK_TIMEOUT estruturado em < 2s
    const startNs = process.hrtime.bigint();
    const timedOut = runStopCheck({
      repositoryRoot: dir,
      cliPath: slowCli,
      sourceRoots: ['src'],
      timeoutMs: 250,
    });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    assert.ok(elapsedMs < 2000, `esperado encerramento < 2000ms, levou ${elapsedMs.toFixed(0)}ms`);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, 'CHECK_TIMEOUT');
    assert.ok(
      typeof timedOut.reason === 'string' && timedOut.reason.includes('[CHECK_TIMEOUT]') && timedOut.reason.includes('Ação:'),
      String(timedOut.reason),
    );

    // (b) Erro JSON estruturado preserva código, resumo, detalhes e fixHint
    const failed = runStopCheck({
      repositoryRoot: dir,
      cliPath: failJsonCli,
      sourceRoots: ['src'],
      timeoutMs: 5000,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'TESTS_FAILED');
    assert.ok(typeof failed.reason === 'string', String(failed.reason));
    assert.ok(failed.reason.includes('[TESTS_FAILED]'), failed.reason);
    assert.ok(failed.reason.includes('tests: 1 teste falhou (AC-9 quebrou)'), failed.reason);
    assert.ok(failed.reason.includes('Ação: Corrija AC-9 e rode novamente.'), failed.reason);

    // (c) Sucesso retorna ok: true e ambiente do subprocesso permanece sanitizado
    const okRes = runStopCheck({
      repositoryRoot: dir,
      cliPath: okEnvCli,
      sourceRoots: ['src', 'app'],
    });
    assert.deepEqual(okRes, { ok: true, code: null, reason: null });
    const dumpedEnv = JSON.parse(readFileSync(envDumpPath, 'utf8'));
    assert.equal(dumpedEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(dumpedEnv.NODE_OPTIONS, undefined);
    assert.equal(dumpedEnv.AEGIS_ROOT, dir);
    assert.equal(dumpedEnv.AEGIS_SRC_DIRS, 'src,app');

    // (d) Fronteiras inválidas de timeoutMs/maxBuffer caem no default seguro
    for (const badValue of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const fallbackRes = runStopCheck({
        repositoryRoot: dir,
        cliPath: okEnvCli,
        sourceRoots: ['src'],
        timeoutMs: badValue,
        maxBuffer: badValue,
      });
      assert.deepEqual(fallbackRes, { ok: true, code: null, reason: null });
    }
  } finally {
    if (hadSecret && prevSecret !== undefined) process.env['ANTHROPIC_API_KEY'] = prevSecret;
    else Reflect.deleteProperty(process.env, 'ANTHROPIC_API_KEY');
    if (hadNodeOpts && prevNodeOpts !== undefined) process.env['NODE_OPTIONS'] = prevNodeOpts;
    else Reflect.deleteProperty(process.env, 'NODE_OPTIONS');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-3: orçamento Stop e adaptadores Claude/Cursor compartilham fonte única consistente', async () => {
  assert.ok(testStepTimeoutMs >= 600_000, `testStepTimeoutMs=${testStepTimeoutMs} deve cobrir a suíte medida (~309s) com margem`);
  assert.ok(
    stopCheckTimeoutMs >= testStepTimeoutMs + 120_000,
    `stopCheckTimeoutMs=${stopCheckTimeoutMs} deve superar testStepTimeoutMs (${testStepTimeoutMs}ms) com 120s de margem`,
  );
  assert.ok(
    stopHookTimeoutSeconds * 1000 > stopCheckTimeoutMs,
    `stopHookTimeoutSeconds (${stopHookTimeoutSeconds}s) deve superar stopCheckTimeoutMs (${stopCheckTimeoutMs}ms)`,
  );

  const claudeRepo = mkdtempSync(resolve(tmpdir(), 'aegis-init-claude-timeout-'));
  const cursorRepo = mkdtempSync(resolve(tmpdir(), 'aegis-init-cursor-timeout-'));
  try {
    for (const [repo, marker] of [[claudeRepo, '.claude'], [cursorRepo, '.cursor']]) {
      mkdirSync(resolve(repo, marker), { recursive: true });
      mkdirSync(resolve(repo, 'src'), { recursive: true });
      mkdirSync(resolve(repo, 'node_modules/@farifran/aegis'), { recursive: true });
      writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'sample-app', type: 'module' }));
      writeFileSync(resolve(repo, 'node_modules/@farifran/aegis/package.json'), JSON.stringify({ name: '@farifran/aegis', version: '0.1.0' }));
      writeFileSync(resolve(repo, 'src/app.mjs'), 'export const ready = true;\n');
    }

    const claudeAnalysis = analyzeProjectForInit(claudeRepo, { env: {} });
    await writeInitArtifacts(claudeRepo, claudeAnalysis, { force: true });
    const claudeSettings = JSON.parse(readFileSync(resolve(claudeRepo, '.claude/settings.json'), 'utf8'));
    assert.equal(claudeSettings.hooks.Stop[0].hooks[0].timeout, stopHookTimeoutSeconds);

    const cursorAnalysis = analyzeProjectForInit(cursorRepo, { env: {} });
    await writeInitArtifacts(cursorRepo, cursorAnalysis, { force: true });
    const cursorHooks = JSON.parse(readFileSync(resolve(cursorRepo, '.cursor/hooks.json'), 'utf8'));
    assert.equal(cursorHooks.hooks.stop[0].timeout, stopHookTimeoutSeconds);
    for (const eventName of ['preToolUse', 'stop']) {
      const timeout = cursorHooks.hooks[eventName]?.[0]?.timeout;
      assert.ok(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0, `timeout inválido em Cursor.${eventName}: ${timeout}`);
    }
    assert.equal(cursorHooks.hooks.beforeSubmitPrompt, undefined);
    assert.equal(cursorHooks.hooks.preCompact, undefined);
  } finally {
    rmSync(claudeRepo, { recursive: true, force: true });
    rmSync(cursorRepo, { recursive: true, force: true });
  }
});

test('AC-4: Stop check que excede o orçamento falha fechado com CHECK_TIMEOUT', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-stop-timeout-limit-'));
  try {
    const slowCli = resolve(dir, 'slow-cli.mjs');
    writeFileSync(slowCli, 'setTimeout(() => {}, 10_000);\n');
    const startNs = process.hrtime.bigint();
    const res = runStopCheck({ repositoryRoot: dir, cliPath: slowCli, sourceRoots: ['src'], timeoutMs: 250 });
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    assert.ok(elapsedMs < 2000, `esperado encerramento < 2000ms, levou ${elapsedMs.toFixed(0)}ms`);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CHECK_TIMEOUT');
    assert.ok(
      typeof res.reason === 'string' && res.reason.includes('[CHECK_TIMEOUT]') && res.reason.includes('250ms'),
      String(res.reason),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-1: project_onboarding blinda writeGitHook, detecta .agents/hooks.json desatualizado e remove branch morto', async () => {
  const onboardingSrc = readFileSync(resolve(rootDir, 'lib/lib/project_onboarding.mjs'), 'utf8');
  assert.equal(onboardingSrc.includes('sem adaptador documentado'), false);

  const baseDir = mkdtempSync(resolve(tmpdir(), 'aegis-onboarding-ac1-'));
  try {
    const outsideGit = resolve(baseDir, 'outside-git');
    const symlinkRepo = resolve(baseDir, 'symlink-repo');
    mkdirSync(outsideGit, { recursive: true });
    mkdirSync(resolve(symlinkRepo, 'src'), { recursive: true });
    writeFileSync(resolve(symlinkRepo, 'package.json'), JSON.stringify({ name: 'sym-app', type: 'module' }));
    writeFileSync(resolve(symlinkRepo, 'src/app.mjs'), 'export const x = 1;\n');
    symlinkSync(outsideGit, resolve(symlinkRepo, '.git'), 'dir');

    const symPlan = analyzeProjectForInit(symlinkRepo, { env: {} });
    await assert.rejects(
      () => writeInitArtifacts(symlinkRepo, symPlan, { force: true, gitHook: true }),
      /unsafe_init_symlink:\.git\/hooks\/pre-commit/u,
    );
    assert.equal(existsSync(resolve(outsideGit, 'hooks')), false);

    const worktreeRepo = resolve(baseDir, 'worktree-repo');
    mkdirSync(resolve(worktreeRepo, 'src'), { recursive: true });
    writeFileSync(resolve(worktreeRepo, 'package.json'), JSON.stringify({ name: 'wt-app', type: 'module' }));
    writeFileSync(resolve(worktreeRepo, 'src/app.mjs'), 'export const x = 1;\n');
    writeFileSync(resolve(worktreeRepo, '.git'), 'gitdir: /tmp/fake-worktree-gitdir\n');

    const wtPlan = analyzeProjectForInit(worktreeRepo, { env: {} });
    const wtRes = await writeInitArtifacts(worktreeRepo, wtPlan, { force: true, gitHook: true });
    assert.ok(wtRes.skipped.includes('.git/hooks/pre-commit'));
    assert.equal(wtRes.created.includes('.git/hooks/pre-commit'), false);

    const hooksRepo = resolve(baseDir, 'hooks-repo');
    mkdirSync(resolve(hooksRepo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(hooksRepo, '.agents'), { recursive: true });
    mkdirSync(resolve(hooksRepo, 'src'), { recursive: true });
    writeFileSync(resolve(hooksRepo, 'package.json'), JSON.stringify({ name: 'hooks-app', type: 'module' }));
    writeFileSync(resolve(hooksRepo, 'src/app.mjs'), 'export const x = 1;\n');
    writeFileSync(resolve(hooksRepo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    writeFileSync(resolve(hooksRepo, '.agents/hooks.json'), JSON.stringify({ 'aegis-integrity-gate': { PreToolUse: [] } }, null, 2));

    const diag = inspectHarnessDiagnostics(hooksRepo);
    assert.ok(
      diag.updateRecommendations.some((r) => r.includes('.agents/hooks.json')),
      `esperada recomendação para .agents/hooks.json, obtido: ${JSON.stringify(diag.updateRecommendations)}`,
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('AC-3: brief_renderer aceita repositoryRoot relativo em appendLiteralSymbolCandidates e renderiza cwd isolado', () => {
  const baseDir = mkdtempSync(resolve(tmpdir(), 'aegis-brief-ac3-'));
  const subRepo = resolve(baseDir, 'sub');
  const prevCwd = process.cwd();
  try {
    mkdirSync(resolve(subRepo, 'src'), { recursive: true });
    writeFileSync(resolve(subRepo, 'src/small.mjs'), 'export const small = 1;\n');
    writeFileSync(
      resolve(subRepo, 'src/huge.mjs'),
      `export const UniqueLiteralSentinelSymbol = 42;\n${'// pad\n'.repeat(45_000)}`,
    );

    process.chdir(baseDir);
    const obs = observeWorkspace('./sub', { skipSkeleton: true });
    const brief = buildDemandBrief({
      repositoryRoot: './sub',
      intent: 'Investigar UniqueLiteralSentinelSymbol no módulo principal',
      workspaceObservation: obs,
    });
    assert.ok(brief.coverage.nextCandidates.includes('src/huge.mjs'));

    const md = renderBriefMarkdown({
      ...brief,
      localCommands: {
        cwd: 'apps/web',
        typecheck: null,
        lint: null,
        test: null,
        testSetup: null,
        protectedPaths: [],
        runtimePrefix: null,
      },
    });
    assert.match(md, /## Comandos locais/u);
    assert.match(md, /cwd: `apps\/web`/u);
  } finally {
    process.chdir(prevCwd);
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('AC-4: source_evidence aplica precedência em buildCodeLiteralRegexes e ignora exclusões em computePartialCoverage', () => {
  const repoDir = mkdtempSync(resolve(tmpdir(), 'aegis-evidence-ac4-'));
  try {
    mkdirSync(resolve(repoDir, 'src'), { recursive: true });
    const pad = '// filler line for large workspace threshold\n'.repeat(120);
    writeFileSync(resolve(repoDir, 'src/target.mjs'), `export function fooBar() { return FooBar(); }\n${pad}`);
    writeFileSync(resolve(repoDir, 'src/partial.mjs'), `export function fooBarBaz() { return myFooBar(); }\n${pad}`);
    writeFileSync(resolve(repoDir, 'src/excluded.mjs'), `export function legacyBillingGateway() { return 1; }\n${pad}`);

    const obs = observeWorkspace(repoDir);
    const ctx = {
      rankedCandidatesOut: [],
      candidateDetailsOut: [],
      hasStrongMatch: false,
      lexicalSilence: false,
      partialCoverage: false,
      uncoveredTerms: [],
    };
    const intent = 'Corrigir fooBar e FooBar, não mexer em src/excluded.mjs nem em legacyBillingGateway ou invoiceReconciler ou ledgerSettlement.';
    const evidence = buildSourceEvidence(repoDir, { intent, discovery: obs.discovery }, obs, { contextData: ctx });
    assert.ok(evidence.some((e) => e.path === 'src/target.mjs'));

    const partialDetail = ctx.candidateDetailsOut.find((c) => c.path === 'src/partial.mjs');
    assert.equal(partialDetail?.anchors?.includes('foobar') ?? false, false);
    assert.equal(ctx.uncoveredTerms.includes('legacybillinggateway'), false);
    assert.equal(ctx.uncoveredTerms.includes('invoicereconciler'), false);
    assert.equal(ctx.partialCoverage, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AC-5: contract_verifier aceita aposentadoria de AC-* com caixa mista em validateContractContinuity', async () => {
  const repoDir = mkdtempSync(resolve(tmpdir(), 'aegis-continuity-ac5-'));
  try {
    mkdirSync(resolve(repoDir, '.harness/runtime'), { recursive: true });
    const contractPath = resolve(repoDir, '.harness/runtime/contract.md');
    const stampPath = resolve(repoDir, '.harness/runtime/contract-verified.json');
    const oldContract = contractData({
      scope: ['Base'], authorizedFiles: ['src/a.mjs'],
      scenarios: [['um', 'a', 'b', 'c'], ['dois', 'd', 'e', 'f'], ['três', 'g', 'h', 'i']],
    });
    await writeContractVerificationStamp({
      stampPath,
      contractData: oldContract,
      sourceRoots: ['src'],
      authorizedPaths: ['src/a.mjs'],
      repositoryRoot: repoDir,
    });

    const retiredMixedCase = contractData({
      scope: ['Base'], authorizedFiles: ['src/a.mjs'],
      decisions: ['Aposenta ac-3: substituído por nova regra'],
      scenarios: [['um', 'a', 'b', 'c'], ['dois', 'd', 'e', 'f']],
    });
    writeContractFixture(contractPath, retiredMixedCase);
    assert.deepEqual(validateContractContinuity({ repositoryRoot: repoDir, contractPath, stampPath }), []);

    const missingRetirement = { ...retiredMixedCase, decisions: [] };
    writeContractFixture(contractPath, missingRetirement);
    const errs = validateContractContinuity({ repositoryRoot: repoDir, contractPath, stampPath });
    assert.equal(errs.length, 1);
    assert.match(errs[0], /AC-3/u);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AC-6: product_checker ajusta --targeted sob projectRoot, ignora .harness em raiz . e deduplica submódulo importado', async () => {
  const baseDir = mkdtempSync(resolve(tmpdir(), 'aegis-checker-ac6-'));
  try {
    // (a) sourceRoots: ['.'] não escaneia .harness/runtime/brief.md em static_checks
    const rootRepo = resolve(baseDir, 'root-layout');
    mkdirSync(resolve(rootRepo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(rootRepo, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(rootRepo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['.'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: null,
    }));
    writeFileSync(resolve(rootRepo, 'app.mjs'), 'export const value = 1;\n');
    writeFileSync(resolve(rootRepo, '.harness/runtime/brief.md'), `token=${'ghp_'}${'a'.repeat(36)}\n`);
    const rootRes = runProductCheck({
      repositoryRoot: rootRepo,
      contractPath: resolve(rootRepo, '.harness/runtime/contract.md'),
      skipDiff: true,
    });
    const staticStage = rootRes.results.find((r) => r.name === 'static_checks');
    assert.equal(staticStage?.ok, true, JSON.stringify(staticStage));

    // (b) --targeted com projectRoot passa caminhos relativos a projectDir para pytest
    const subProjRepo = resolve(baseDir, 'subproj-targeted');
    mkdirSync(resolve(subProjRepo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(subProjRepo, 'bin'), { recursive: true });
    mkdirSync(resolve(subProjRepo, 'apps/web/src'), { recursive: true });
    const fakePytest = resolve(subProjRepo, 'bin/pytest');
    const capturePath = resolve(subProjRepo, 'pytest-capture.json');
    writeFileSync(fakePytest, [
      `#!${process.execPath}`,
      "import { writeFileSync } from 'node:fs';",
      `const capturePath = ${JSON.stringify(capturePath)};`,
      "const lines = [process.cwd(), ...process.argv.slice(2)];",
      "writeFileSync(capturePath, `${lines.join('\\n')}\\n`);",
      "for (const arg of process.argv.slice(2)) {",
      "  if (arg.startsWith('--junitxml=')) writeFileSync(arg.slice('--junitxml='.length), '<testsuite tests=\"1\"><testcase classname=\"calc\" name=\"AC-1\"/></testsuite>');",
      '}',
      '',
    ].join('\n'));
    chmodSync(fakePytest, 0o755);
    writeFileSync(resolve(subProjRepo, '.harness/config/project.json'), JSON.stringify({
      projectRoot: 'apps/web',
      sourceRoots: ['apps/web/src'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: [fakePytest],
    }));
    writeFileSync(resolve(subProjRepo, 'apps/web/src/calc.mjs'), 'export const add = (a, b) => a + b;\n');
    writeFileSync(resolve(subProjRepo, 'apps/web/src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1', () => { assert.equal(add(1, 2), 3); });\n");
    writeFileSync(resolve(subProjRepo, 'apps/web/src/other.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('other', () => { assert.equal(1 + 1, 2); });\n");
    initGitRepo(subProjRepo);
    writeFileSync(resolve(subProjRepo, 'apps/web/src/calc.mjs'), 'export const add = (a, b) => a + b + 0;\n');

    const targetedRes = runProductCheck({
      repositoryRoot: subProjRepo,
      contractPath: resolve(subProjRepo, '.harness/runtime/contract.md'),
      allowPaths: ['apps/web/src/calc.mjs'],
      targeted: true,
    });
    assert.equal(targetedRes.ok, true, JSON.stringify(targetedRes));
    const [capturedCwd, ...capturedArgs] = readFileSync(capturePath, 'utf8').trim().split('\n');
    assert.equal(realpathSync(capturedCwd), realpathSync(resolve(subProjRepo, 'apps/web')));
    assert.ok(capturedArgs.includes('src/calc.test.mjs'), JSON.stringify(capturedArgs));
    assert.equal(capturedArgs.includes('apps/web/src/calc.test.mjs'), false);

    // (c) importação duplicada do mesmo submódulo não duplica contagem de casos/asserções
    const dupRepo = resolve(baseDir, 'dup-submod');
    mkdirSync(resolve(dupRepo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(dupRepo, '.harness/runtime'), { recursive: true });
    mkdirSync(resolve(dupRepo, 'src/suites'), { recursive: true });
    writeFileSync(resolve(dupRepo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(dupRepo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'],
      typecheckCommand: null,
      lintCommand: null,
    }));
    writeFileSync(resolve(dupRepo, 'src/suites/extra.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nconst v = 2;\ntest('AC-2: sub', () => { assert.equal(v, 2); });\n");
    writeFileSync(resolve(dupRepo, 'src/main.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport './suites/extra.mjs';\nimport './suites/extra.mjs';\nconst n = 1;\ntest('AC-1: main', () => { assert.equal(n, 1); });\n");
    initGitRepo(dupRepo);

    const dupContract = contractData({
      scope: ['Remover import duplicado'], authorizedFiles: ['src/main.test.mjs'],
      scenarios: [['main', 'a', 'b', 'c'], ['sub', 'd', 'e', 'f']],
    });
    const dupContractPath = resolve(dupRepo, '.harness/runtime/contract.md');
    writeContractFixture(dupContractPath, dupContract);
    await writeContractVerificationStamp({
      stampPath: resolve(dupRepo, '.harness/runtime/contract-verified.json'),
      contractData: dupContract,
      sourceRoots: ['src'],
      authorizedPaths: ['src/main.test.mjs'],
      repositoryRoot: dupRepo,
    });
    writeFileSync(resolve(dupRepo, 'src/main.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport './suites/extra.mjs';\nconst n = 1;\ntest('AC-1: main', () => { assert.equal(n, 1); });\n");

    const dupRes = runProductCheck({
      repositoryRoot: dupRepo,
      contractPath: dupContractPath,
    });
    const dupTestStage = dupRes.results.find((r) => r.name === 'product_tests');
    assert.notEqual(dupTestStage?.code, 'TEST_ASSERTION_REGRESSION', JSON.stringify(dupTestStage));
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('AC-1: init --answers rejeita travessia, caminho absoluto externo e symlink fora da fronteira do repositório', () => {
  const outerDir = mkdtempSync(resolve(tmpdir(), 'aegis-init-answers-ac1-'));
  try {
    const validPayload = JSON.stringify({ data: 'local-first', dependencies: 'freeze', boundaries: 'domain-pure' });
    const outsideAnswers = resolve(outerDir, 'fora.json');
    const repoDir = resolve(outerDir, 'repo');
    mkdirSync(resolve(repoDir, 'src'), { recursive: true });
    writeFileSync(resolve(repoDir, 'package.json'), JSON.stringify({ name: 'ac1-init-answers' }));
    writeFileSync(resolve(repoDir, 'src/app.mjs'), 'export const value = 1;\n');
    writeFileSync(outsideAnswers, validPayload);
    symlinkSync(outsideAnswers, resolve(repoDir, 'link-answers.json'));

    for (const unsafeArg of ['../fora.json', outsideAnswers, 'link-answers.json']) {
      const res = runAegisCli(repoDir, ['init', '--yes', '--no-audit', '--answers', unsafeArg]);
      assert.notEqual(res.status, 0, `${unsafeArg} deveria falhar`);
      assert.ok(
        res.stderr.includes('invalid_init_answers:unsafe_path'),
        `${unsafeArg} deve retornar invalid_init_answers:unsafe_path, veio: ${res.stderr}`,
      );
      assert.equal(existsSync(resolve(repoDir, '.harness/config/project.json')), false);
      assert.equal(existsSync(resolve(repoDir, 'ARCHITECTURE.md')), false);
    }

    writeFileSync(resolve(repoDir, 'answers.json'), validPayload);
    const okRes = runAegisCli(repoDir, ['init', '--yes', '--no-audit', '--answers', 'answers.json']);
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.ok(okRes.stdout.includes('[AEGIS][INIT] OK'), okRes.stdout);
    assert.equal(existsSync(resolve(repoDir, '.harness/config/project.json')), true);
    assert.equal(existsSync(resolve(repoDir, 'ARCHITECTURE.md')), true);
  } finally {
    rmSync(outerDir, { recursive: true, force: true });
  }
});

test('AC-2: validateReviewStamp dispensa S4.1 ausente em risco normal e exige S4.1 sem hint SKIP em risco alto', () => {
  const repoDir = mkdtempSync(resolve(tmpdir(), 'aegis-risk-hint-ac2-'));
  try {
    mkdirSync(resolve(repoDir, 'src'), { recursive: true });
    mkdirSync(resolve(repoDir, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repoDir, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(repoDir, 'src/app.mjs'), 'export const ok = 1;\n');
    writeFileSync(resolve(repoDir, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
    initGitRepo(repoDir);

    const buildContract = (risk) => contractData({
      scope: ['Validar política de carimbo S4.1 ausente por risco.'],
      authorizedFiles: ['src/app.mjs'],
      risk,
      scenarios: [
        ['normal', 'contrato ativo sem carimbo.', 'validar revisão em risco normal.', 'retorna NOT_REQUIRED.'],
        ['alto', 'contrato ativo de risco alto sem carimbo.', 'validar revisão em risco alto.', 'falha fechado e omite record-review SKIP.'],
      ],
    });

    const contractPath = resolve(repoDir, '.harness/runtime/contract.md');
    const sealFlow = buildContractSealFlow();

    writeContractFixture(contractPath, buildContract('normal'));
    const normalMissing = validateReviewStamp({ repositoryRoot: repoDir, contractPath });
    assert.equal(normalMissing.ok, true);
    assert.equal(normalMissing.required, false);
    assert.equal(normalMissing.status, 'NOT_REQUIRED');

    writeContractFixture(contractPath, buildContract('high'));
    const highMissing = validateReviewStamp({ repositoryRoot: repoDir, contractPath });
    assert.equal(highMissing.ok, false);
    assert.ok(highMissing.reason.includes(sealFlow), highMissing.reason);
    assert.equal(highMissing.reason.includes('record-review SKIP'), false, highMissing.reason);
    assert.ok(highMissing.reason.endsWith('.'), highMissing.reason);

    const cliRes = runAegisCli(repoDir, ['verify-contract']);
    assert.equal(cliRes.status, 1, cliRes.stderr);
    assert.equal(cliRes.stderr.includes('record-review SKIP'), false, cliRes.stderr);
    assert.ok(cliRes.stderr.includes('attest_review'), cliRes.stderr);
    assert.ok(cliRes.stderr.includes('Auditoria S4.1 ainda não registrada'), cliRes.stderr);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('AC-1: bloqueio de traversal relativo e symlink em submódulo importado impede bypass de TEST_ASSERTION_REGRESSION', async () => {
  const outerDir = mkdtempSync(resolve(tmpdir(), 'aegis-submod-traversal-ac1-'));
  try {
    const externalSub = resolve(outerDir, 'externo.mjs');
    writeFileSync(externalSub, [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('externo inflado', () => { assert.equal(1 + 1, 2); assert.equal(2 + 2, 4); });",
      '',
    ].join('\n'));

    const buildRepo = (name) => {
      const repo = resolve(outerDir, name);
      mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
      mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
      mkdirSync(resolve(repo, 'src/suites'), { recursive: true });
      writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
      writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
        sourceRoots: ['src'],
        typecheckCommand: null,
        lintCommand: null,
      }));
      return repo;
    };

    const sealContract = async (repo, authorizedPaths) => {
      const contract = contractData({
        scope: ['Ajustar testes'], authorizedFiles: authorizedPaths,
        decisions: ['Manter asserções.'],
        scenarios: [['soma', 'dois inteiros', 'executa', 'valida'], ['zero', 'dois zeros', 'executa', 'valida']],
      });
      const contractPath = resolve(repo, '.harness/runtime/contract.md');
      writeContractFixture(contractPath, contract);
      await writeContractVerificationStamp({
        stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
        contractData: contract,
        sourceRoots: ['src'],
        authorizedPaths,
        repositoryRoot: repo,
      });
      return contractPath;
    };

    const baseTest = [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "const add = (a, b) => a + b;",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 3), 5); });",
      "test('AC-2: zero', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n');

    // (a) traversal relativo ./../../externo.mjs fora do repositório
    const repoTrav = buildRepo('repo-trav');
    writeFileSync(resolve(repoTrav, 'src/calc.test.mjs'), baseTest);
    initGitRepo(repoTrav);
    const travContractPath = await sealContract(repoTrav, ['src/calc.test.mjs']);
    writeFileSync(resolve(repoTrav, 'src/calc.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import './../../externo.mjs';",
      "const add = (a, b) => a + b;",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); });",
      "test('AC-2: zero', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n'));
    const travRes = runProductCheck({ repositoryRoot: repoTrav, contractPath: travContractPath });
    assert.equal(travRes.ok, false);
    assert.equal(travRes.results.find((r) => r.name === 'product_tests')?.code, 'TEST_ASSERTION_REGRESSION', JSON.stringify(travRes.results));

    // (b) symlink folha dentro do repositório apontando para arquivo externo
    const repoSym = buildRepo('repo-sym');
    symlinkSync(externalSub, resolve(repoSym, 'src/suites/link.mjs'));
    writeFileSync(resolve(repoSym, 'src/calc.test.mjs'), baseTest);
    initGitRepo(repoSym);
    const symContractPath = await sealContract(repoSym, ['src/calc.test.mjs']);
    writeFileSync(resolve(repoSym, 'src/calc.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import './suites/link.mjs';",
      "const add = (a, b) => a + b;",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); });",
      "test('AC-2: zero', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n'));
    const symRes = runProductCheck({ repositoryRoot: repoSym, contractPath: symContractPath });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.results.find((r) => r.name === 'product_tests')?.code, 'TEST_ASSERTION_REGRESSION', JSON.stringify(symRes.results));

    // (c) substituição de submódulo regular de HEAD por symlink no worktree permanece fail-closed
    const repoSwap = buildRepo('repo-swap');
    mkdirSync(resolve(repoSwap, 'dist'), { recursive: true });
    writeFileSync(resolve(repoSwap, 'dist/sub.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('sub base', () => { assert.equal(2 + 2, 4); assert.equal(3 + 3, 6); });",
      '',
    ].join('\n'));
    const swapTest = [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import './../dist/sub.mjs';",
      "test('AC-1: soma', () => { assert.equal(1 + 1, 2); });",
      "test('AC-2: zero', () => { assert.equal(0 + 0, 0); });",
      '',
    ].join('\n');
    writeFileSync(resolve(repoSwap, 'src/calc.test.mjs'), swapTest);
    initGitRepo(repoSwap);
    const swapContractPath = await sealContract(repoSwap, ['src/calc.test.mjs']);
    rmSync(resolve(repoSwap, 'dist/sub.mjs'));
    symlinkSync(externalSub, resolve(repoSwap, 'dist/sub.mjs'));
    writeFileSync(resolve(repoSwap, 'src/calc.test.mjs'), `${swapTest}// touch\n`);
    const swapRes = runProductCheck({
      repositoryRoot: repoSwap,
      contractPath: swapContractPath,
    });
    assert.equal(swapRes.ok, false);
    assert.equal(swapRes.results.find((r) => r.name === 'product_tests')?.code, 'TEST_ASSERTION_REGRESSION', JSON.stringify(swapRes.results));
  } finally {
    rmSync(outerDir, { recursive: true, force: true });
  }
});

test('AC-2: preservação de submódulo interno legítimo dentro do repositório contabiliza asserções sem falso positivo', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-submod-internal-ac2-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    mkdirSync(resolve(repo, 'src/unit'), { recursive: true });
    mkdirSync(resolve(repo, 'src/suites'), { recursive: true });
    writeFileSync(resolve(repo, '.gitignore'), '.harness/runtime/\n');
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'],
      typecheckCommand: null,
      lintCommand: null,
    }));
    writeFileSync(resolve(repo, 'src/suites/extra.mjs'), "export const noop = 1;\n");
    writeFileSync(resolve(repo, 'src/unit/main.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "const add = (a, b) => a + b;",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 3), 5); });",
      "test('AC-2: zero', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n'));
    initGitRepo(repo);

    const contract = contractData({
      scope: ['Mover asserção para submódulo interno regular'],
      authorizedFiles: ['src/unit/main.test.mjs', 'src/suites/extra.mjs'],
      decisions: ['Reorganizar em submódulo interno.'],
      scenarios: [['soma', 'dois inteiros', 'executa', 'valida'], ['zero', 'dois zeros', 'executa', 'valida']],
    });
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeContractFixture(contractPath, contract);
    await writeContractVerificationStamp({
      stampPath: resolve(repo, '.harness/runtime/contract-verified.json'),
      contractData: contract,
      sourceRoots: ['src'],
      authorizedPaths: ['src/unit/main.test.mjs', 'src/suites/extra.mjs'],
      repositoryRoot: repo,
    });

    writeFileSync(resolve(repo, 'src/suites/extra.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('extra soma', () => { assert.equal(2 + 3, 5); });",
      '',
    ].join('\n'));
    writeFileSync(resolve(repo, 'src/unit/main.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import './../suites/extra.mjs';",
      "const add = (a, b) => a + b;",
      "test('AC-1: soma', () => { assert.equal(add(1, 2), 3); });",
      "test('AC-2: zero', () => { assert.equal(add(0, 0), 0); });",
      '',
    ].join('\n'));

    const res = runProductCheck({ repositoryRoot: repo, contractPath });
    const stage = res.results.find((r) => r.name === 'product_tests');
    assert.equal(res.ok, true, JSON.stringify(res.results));
    assert.equal(stage?.code, 'PASS', JSON.stringify(stage));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function setupLote4Repo(prefix, { brief = true } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }));
  writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) { return a + b; }\n');
  writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\ntest('AC-2: zero', () => { assert.equal(add(0, 0), 0); });\n");
  initGitRepo(repo);
  if (brief) writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
  return repo;
}

function runLote4Act(repo, args, inputObj = null) {
  const res = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), ...args], {
    cwd: repo, env: humanEnvFor(repo), encoding: 'utf8',
    ...(inputObj === null ? {} : { input: JSON.stringify(inputObj) }),
  });
  return { status: res.status, stderr: res.stderr, envelope: JSON.parse(res.stdout) };
}

test('AC-1 submit_decision projeta apenas ask_user com template minimo cobrindo os 8 campos obrigatorios', () => {
  const repo = setupLote4Repo('aegis-lote4-ac1-');
  try {
    const obs = runLote4Act(repo, ['observe']);
    assert.equal(obs.envelope.action.id, 'submit_decision');
    assert.deepEqual(obs.envelope.action.alternatives.map((a) => a.id), ['ask_user']);
    const alt = obs.envelope.action.alternatives[0];
    assert.equal(alt.inputSchema, undefined);
    assert.match(alt.context.guard, /Demanda clara vence repo/u);
    assert.equal(typeof alt.template.trigger, 'string');
    assert.ok(alt.template.trigger.length > 0);
    assert.deepEqual(
      Object.keys(alt.template.questions[0]).sort(),
      ['assumption', 'challenge', 'consequence', 'default', 'evidence', 'options', 'recommended', 'recommendedReason'],
    );
    assert.match(alt.template.questions[0].evidence, /UNKNOWN:/u);
    assert.ok(Array.isArray(alt.template.questions[0].options) && alt.template.questions[0].options.length >= 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2 declare_gap e formulate_questions falham fechado com STATE_ACTION_ILLEGAL e gaps.json e ignorado', () => {
  const repo = setupLote4Repo('aegis-lote4-ac2-');
  try {
    const gapsPath = resolve(repo, '.harness/runtime/gaps.json');
    const obs = runLote4Act(repo, ['observe']);
    const gap = runLote4Act(repo, ['act'], {
      action: 'declare_gap', revision: obs.envelope.revision,
      payload: { trigger: 'material_gap', gaps: [{ assumption: 'A', default: 'B', evidence: 'UNKNOWN: x', consequence: 'C' }] },
    });
    assert.equal(gap.status, 1);
    assert.equal(gap.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
    assert.equal(existsSync(gapsPath), false);
    const form1 = runLote4Act(repo, ['act'], {
      action: 'formulate_questions', revision: runLote4Act(repo, ['observe']).envelope.revision,
      payload: { source: 'fallback', fallbackReason: 'x', questions: [] },
    });
    assert.equal(form1.status, 1);
    assert.equal(form1.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
    writeFileSync(gapsPath, JSON.stringify({ trigger: 'material_gap', gaps: [{ assumption: 'A', default: 'B', evidence: 'UNKNOWN: x', consequence: 'C' }] }));
    const obs2 = runLote4Act(repo, ['observe']);
    assert.equal(obs2.envelope.action.id, 'submit_decision');
    assert.equal(obs2.envelope.actor, 'model');
    const form2 = runLote4Act(repo, ['act'], {
      action: 'formulate_questions', revision: obs2.envelope.revision,
      payload: { source: 'fallback', fallbackReason: 'x', questions: [] },
    });
    assert.equal(form2.status, 1);
    assert.equal(form2.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3 ask_user com evidencias validas completa ciclo answer_questions e sela proveniencia humano', () => {
  const repo = setupLote4Repo('aegis-lote4-ac3-', { brief: false });
  try {
    const start = runLote4Act(repo, ['act'], {
      action: 'start', revision: runLote4Act(repo, ['observe']).envelope.revision,
      payload: { demand: 'ajustar arredondamento em src/calc.mjs' },
    });
    const question = {
      assumption: 'Arredondar para cima', challenge: 'Truncar preserva total',
      consequence: 'Muda resultado', evidence: 'UNKNOWN: regra não definida',
      options: ['Arredondar', 'Truncar'], recommended: 1,
      recommendedReason: 'Preserva total', default: 'Truncar',
    };
    const weak = runLote4Act(repo, ['act'], {
      action: 'ask_user', revision: start.envelope.revision,
      payload: { trigger: 'material_gap', questions: [{ ...question, evidence: 'preguiça' }] },
    });
    assert.equal(weak.status, 1);
    assert.equal(weak.envelope.errors[0].field, '/payload/questions/0/evidence');
    const asked = runLote4Act(repo, ['act'], {
      action: 'ask_user', revision: runLote4Act(repo, ['observe']).envelope.revision,
      payload: { trigger: 'material_gap', questions: [question] },
    });
    assert.equal(asked.status, 0, asked.stderr);
    assert.equal(asked.envelope.actor, 'human');
    assert.equal(asked.envelope.action.id, 'answer_questions');
    const answered = runLote4Act(repo, ['act'], { action: 'answer_questions', revision: asked.envelope.revision, payload: { answers: [null] } });
    assert.equal(answered.status, 0, answered.stderr);
    assert.equal(answered.envelope.action.id, 'submit_decision');
    assert.equal(answered.envelope.action.alternatives, undefined);
    const submitted = runLote4Act(repo, ['act'], {
      action: 'submit_decision', revision: answered.envelope.revision,
      payload: {
        authorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs'],
        scope: ['Ajustar add em src/calc.mjs.'],
        scenarios: [['main', 'soma', 'a', 'add', 'soma'], ['boundary', 'zero', 'zero', 'add', 'zero']],
      },
    });
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(submitted.envelope.state, 'SEAL_REQUIRED');
    const contractText = readFileSync(resolve(repo, '.harness/runtime/contract.json'), 'utf8');
    assert.ok(contractText.includes('default registrado (sem escolha humana): Arredondar para cima -> Truncar'));
    assert.equal(contractText.includes('via agente-perguntas'), false);
    assert.equal(contractText.includes('via fallback'), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-1 Claude Code emite hookSpecificOutput sem duplicação em UserPromptSubmit e systemMessage em PreCompact', () => {
  const promptRes = formatContextResponse('claude', 'UserPromptSubmit', 'brief ativo');
  assert.deepEqual(Object.keys(promptRes), ['hookSpecificOutput']);
  assert.equal('additionalContext' in promptRes, false);
  assert.deepEqual(promptRes, {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'brief ativo' },
  });

  const compactRes = formatContextResponse('claude', 'PreCompact', 'resumo selado');
  assert.deepEqual(Object.keys(compactRes), ['systemMessage']);
  assert.equal('hookSpecificOutput' in compactRes, false);
  assert.equal('additionalContext' in compactRes, false);
  assert.deepEqual(compactRes, { systemMessage: 'resumo selado' });

  for (const empty of ['', '   ', null, undefined]) {
    assert.deepEqual(formatContextResponse('claude', 'UserPromptSubmit', empty), {});
    assert.deepEqual(formatContextResponse('claude', 'PreCompact', empty), {});
  }
});

test('AC-2 Antigravity normaliza PreInvocation, extrai lastUserInput e emite injectSteps protojson estrito', () => {
  assert.equal(normalizeHookEventName('PreInvocation'), 'PreInvocation');
  assert.equal(normalizeHookEventName('preinvocation'), 'PreInvocation');
  assert.equal(detectHookDialect({ hookEventName: 'PreInvocation', invocationNum: 0 }), 'antigravity');
  assert.equal(
    extractHookPromptText({ hookEventName: 'PreInvocation', lastUserInput: 'ajustar taxa de entrega', prompt: 'ignorado' }),
    'ajustar taxa de entrega',
  );
  assert.equal(extractHookPromptText({ lastUserInput: '   ' }), null);

  const injected = formatContextResponse('antigravity', 'PreInvocation', '[AEGIS_ENVELOPE] {}');
  assert.deepEqual(Object.keys(injected), ['injectSteps']);
  assert.equal('additionalContext' in injected, false);
  assert.equal('hookSpecificOutput' in injected, false);
  assert.deepEqual(injected, {
    injectSteps: [{ systemMessage: { systemMessage: '[AEGIS_ENVELOPE] {}' } }],
  });
  assert.deepEqual(formatContextResponse('antigravity', 'PreInvocation', ''), {});
  assert.deepEqual(formatContextResponse('antigravity', 'PreInvocation', null), {});
});

test('AC-3 Guarda de PreInvocation libera apenas invocationNum zero exato e falha fechado em fronteiras', () => {
  assert.equal(shouldInjectPreInvocation({ hookEventName: 'PreInvocation', invocationNum: 0 }), true);
  for (const blocked of [
    { invocationNum: 1 },
    { invocationNum: -1 },
    { invocationNum: -0 },
    { invocationNum: Number.NaN },
    { invocationNum: Number.POSITIVE_INFINITY },
    { invocationNum: Number.NEGATIVE_INFINITY },
    { invocationNum: '0' },
    { invocationNum: null },
    {},
    null,
    undefined,
    0,
  ]) {
    assert.equal(shouldInjectPreInvocation(blocked), false, `deveria bloquear ${String(blocked)}`);
  }
});

test('AC-4 Cursor não emite payload morto duplicado em beforeSubmitPrompt nem em preCompact', () => {
  for (const input of ['brief longo', '', '   ', null, undefined]) {
    const submitRes = formatContextResponse('cursor', 'UserPromptSubmit', input);
    assert.deepEqual(Object.keys(submitRes), ['continue']);
    assert.equal(submitRes.continue, true);
    assert.equal('additionalContext' in submitRes, false);
    assert.equal('additional_context' in submitRes, false);

    const compactRes = formatContextResponse('cursor', 'PreCompact', input);
    assert.deepEqual(compactRes, {});
    assert.equal('additionalContext' in compactRes, false);
    assert.equal('additional_context' in compactRes, false);
  }
});

test('AC-5 Cursor onboarding gera apenas preToolUse e stop e merge preserva hooks do usuário limpando eventos obsoletos do Aegis', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-cursor-clean-'));
  try {
    mkdirSync(resolve(repo, '.cursor'), { recursive: true });
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, 'node_modules/@farifran/aegis'), { recursive: true });
    writeFileSync(resolve(repo, 'package.json'), JSON.stringify({ name: 'cursor-demo', type: 'module' }));
    writeFileSync(resolve(repo, 'node_modules/@farifran/aegis/package.json'), JSON.stringify({ name: '@farifran/aegis', version: '0.1.0' }));
    writeFileSync(resolve(repo, 'src/app.mjs'), 'export const ok = true;\n');

    const freshPlan = analyzeProjectForInit(repo, { env: {} });
    await writeInitArtifacts(repo, freshPlan, {});
    const freshHooks = JSON.parse(readFileSync(resolve(repo, '.cursor/hooks.json'), 'utf8'));
    assert.deepEqual(Object.keys(freshHooks.hooks).sort(), ['preToolUse', 'stop']);
    assert.ok(freshHooks.hooks.preToolUse[0].timeout > 0);
    assert.equal(freshHooks.hooks.stop[0].timeout, stopHookTimeoutSeconds);

    const legacy = {
      version: 1,
      hooks: {
        preToolUse: [{ command: 'node ./custom-pre.mjs' }, { command: 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs', timeout: 10 }],
        beforeSubmitPrompt: [{ command: 'node ./user-prompt.mjs' }, { command: 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs', timeout: 30 }],
        preCompact: [{ command: 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs', timeout: 15 }],
        stop: [{ command: 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs', timeout: 300 }],
      },
    };
    writeFileSync(resolve(repo, '.cursor/hooks.json'), `${JSON.stringify(legacy, null, 2)}\n`);
    await writeInitArtifacts(repo, analyzeProjectForInit(repo, { env: {} }), { force: true });
    const merged = JSON.parse(readFileSync(resolve(repo, '.cursor/hooks.json'), 'utf8'));
    assert.equal(merged.hooks.preToolUse.some((h) => h.command === 'node ./custom-pre.mjs'), true);
    assert.equal(merged.hooks.preToolUse.some((h) => h.command.includes('aegis_hook.mjs')), true);
    assert.deepEqual(merged.hooks.beforeSubmitPrompt, [{ command: 'node ./user-prompt.mjs' }]);
    assert.equal(merged.hooks.preCompact, undefined);
    assert.equal(merged.hooks.stop.length, 1);
    assert.equal(merged.hooks.stop[0].timeout, stopHookTimeoutSeconds);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
