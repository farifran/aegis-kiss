import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { injectBrief } from '../../lib/brief_injection.mjs';
import {
  detectHookDialect,
  formatContextResponse,
  formatPreToolUseResponse,
  formatStopResponse,
  isReadOnlyHookTool,
  resolveHookRepoRoot,
  shouldSkipStopHook,
  stopCheckMaxBufferBytes,
  stopCheckTimeoutMs,
} from '../../lib/hook_runtime.mjs';

import { defaultMaxSafeReadBytes, writeFileAtomicSafeSync } from '../../lib/safe_fs.mjs';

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
    const res = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.notEqual(res.status, 0, `eslint deveria falhar: ${res.stdout}${res.stderr}`);
    for (const marker of ['Async callback in forEach', 'use-isnan', 'Mixed then', 'no-async-promise-executor', 'Bracket access', 'no-useless-catch']) {
      assert.ok(res.stdout.includes(marker), `esperado ${marker} em: ${res.stdout}`);
    }
    writeFileSync(resolve(dir, 'src/bad.mjs'), 'export function ok(v) { return Number.isNaN(v) ? 0 : v; }\n');
    const clean = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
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
    '/work/consumer',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/dev/aegis-source',
      entryScriptPath: '/work/consumer/node_modules/@farifran/aegis/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/tmp/unrelated',
    }),
    '/work/consumer',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/dev/aegis-source',
      entryScriptPath: '/work/consumer/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/work/consumer/.agents',
    }),
    '/work/consumer',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: { CLAUDE_PROJECT_DIR: '/work/claude-app' },
      payload: { workspace_roots: ['/work/other'] },
    }),
    '/work/claude-app',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: {},
      payload: { workspace_roots: ['', '  ', '/work/cursor-app'] },
    }),
    '/work/cursor-app',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: { AEGIS_ROOT: '/work/explicit-root', CLAUDE_PROJECT_DIR: '/work/claude-app' },
    }),
    '/work/explicit-root',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/usr/local/lib/node_modules/@farifran/aegis',
      env: {},
      payload: { cwd: '/work/global-consumer/.agents' },
    }),
    '/work/global-consumer',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/consumer/node_modules/@farifran/aegis',
      env: {},
      payload: { cwd: '/work/consumer/packages/web' },
    }),
    '/work/consumer',
  );
  assert.equal(
    resolveHookRepoRoot({
      packageRoot: '/work/aegis-repo',
      entryScriptPath: '/work/aegis-repo/.agents/aegis_hook.mjs',
      env: {},
      cwd: '/tmp/unrelated',
    }),
    '/work/aegis-repo',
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

  assert.deepEqual(formatContextResponse('antigravity', 'UserPromptSubmit', ''), {});
  assert.deepEqual(formatContextResponse('claude', 'PreCompact', 'ctx'), {
    additionalContext: 'ctx',
    hookSpecificOutput: { hookEventName: 'PreCompact', additionalContext: 'ctx' },
  });
  assert.deepEqual(formatContextResponse('cursor', 'UserPromptSubmit', null), { continue: true });
  assert.deepEqual(formatContextResponse('cursor', 'UserPromptSubmit', 'brief'), {
    continue: true, additionalContext: 'brief', additional_context: 'brief',
  });
  assert.deepEqual(formatContextResponse('cursor', 'PreCompact', 'ctx'), {
    additionalContext: 'ctx', additional_context: 'ctx',
  });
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
