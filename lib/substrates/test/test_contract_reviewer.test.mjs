import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  isContractReviewedForCycle,
  isContractReviewedForDigest,
  readContractReviewStamp,
  resolveReviewApiKey,
  runContractReview,
} from '../../lib/contract_reviewer.mjs';
import { verifyContractMarkdown } from '../../lib/contract_verifier.mjs';
import { inspectHarnessDiagnostics } from '../../lib/project_onboarding.mjs';
import { loadProjectConfig } from '../../lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../../..');

function execNodeAsync(args, { cwd, env, input = null }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', rejectRun);
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) resolveRun({ stdout, stderr });
      else rejectRun(new Error(`exit ${code}: ${stderr || stdout}`));
    });
    if (input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}

function makeTempRepo() {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-review-test-'));
  cpSync(resolve(rootDir, 'lib'), resolve(dir, 'lib'), { recursive: true });
  cpSync(resolve(rootDir, '.agents'), resolve(dir, '.agents'), { recursive: true });
  symlinkSync(resolve(rootDir, 'node_modules'), resolve(dir, 'node_modules'), 'dir');
  mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
  mkdirSync(resolve(dir, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(dir, 'src'), { recursive: true });
  writeFileSync(resolve(dir, 'ARCHITECTURE.md'), '# Arquitetura\n\n## Regras\n\n- `PRODUCT-BOUNDARY` [hard]: Alterar apenas `src/`.\n');
  writeFileSync(resolve(dir, 'src/widget.ts'), 'export function focusWidget(el: HTMLElement): void {\n  el.focus({ preventScroll: true });\n}\n');
  return dir;
}

const validContract = [
  '# Contrato',
  '',
  '## Escopo',
  'Restaurar foco em `src/widget.ts` após rebuild.',
  '',
  '## Arquivos',
  '- `src/widget.ts` — restaurar foco após `replaceChildren()`/`clearCache()`.',
  '',
  '## Decisões',
  '- Manter `preventScroll: true`.',
  '',
  '## Casos de prova',
  '### AC-1: Foco restaurado',
  '- Dado: elemento focado antes do rebuild',
  '- Quando: `focusWidget` é chamado após rebuild',
  '- Então: `el.focus` recebe `{ preventScroll: true }`',
  '',
  '### AC-2: Elemento ausente',
  '- Dado: container sem elemento alvo',
  '- Quando: rebuild termina',
  '- Então: não lança erro',
].join('\n') + '\n';

async function startMockReviewServer() {
  const receivedBodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (auth !== 'Bearer test-secret-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedBodies.push(parsed);
      const sys = String(parsed?.messages?.[0]?.content ?? '');
      const content = sys.includes('Provas Falsificáveis')
        ? '- AC-2: adicionar asserção explícita sobre `document.activeElement`.'
        : 'SEM_ACHADOS';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content } }],
        usage: {
          prompt_tokens: 2000,
          prompt_tokens_details: { cached_tokens: 500 },
          completion_tokens: 100,
          completion_tokens_details: { reasoning_tokens: 40 },
        },
      }));
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return { server, endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, receivedBodies };
}

test('Contract reviewer core, anti-loop, dry-run & Stop hook', async () => {
  const repo = makeTempRepo();
  const { server, endpoint, receivedBodies } = await startMockReviewServer();
  try {
    // 1. Slash isolado entre backticks em ## Arquivos (`replaceChildren()`/`clearCache()`) não dispara falso positivo
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    writeFileSync(contractPath, validContract);
    const verifyRes = verifyContractMarkdown({ repositoryRoot: repo, contractPath });
    assert.equal(verifyRes.ok, true, `Expected slash prose separator to pass, got: ${JSON.stringify(verifyRes.errors)}`);

    // 2. Validação de segurança em project.json: proíbe segredo literal e endpoint HTTP não-local
    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'],
      contractReview: { enabled: true, apiKey: 'oc_sk_forbidden_literal' },
    }));
    assert.throws(() => loadProjectConfig(repo), /contractReview_secret_forbidden/);

    writeFileSync(resolve(repo, '.harness/config/project.json'), JSON.stringify({
      sourceRoots: ['src'],
      contractReview: { enabled: true, endpoint: 'http://example.com/v1/chat/completions' },
    }));
    assert.throws(() => loadProjectConfig(repo), /invalid_project_config:contractReview\.endpoint/);

    // 3. Configuração válida com endpoint mock local
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
      sourceRoots: ['src'],
      typecheckCommand: null,
      lintCommand: null,
      testCommand: null,
      contractReview: {
        enabled: true,
        endpoint,
        model: 'muse-ember-1.0',
        effort: 'max',
        apiKeyEnv: 'TEST_REVIEW_KEY',
        autoOnDryRun: true,
      },
    }, null, 2)}\n`);

    // 4. Sem chave de ambiente: skip seguro sem quebrar --dry-run
    const skipped = await runContractReview({ repositoryRoot: repo, env: {} });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.code, 'REVIEW_API_KEY_MISSING');
    assert.equal(receivedBodies.length, 0);

    // 5. Execução real dos 3 auditores em paralelo: anexa código real de src/widget.ts, calcula custo e grava selo anti-loop
    const ran = await runContractReview({
      repositoryRoot: repo,
      env: { TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.equal(ran.ok, true);
    assert.equal(ran.cached, false);
    assert.equal(ran.code, 'REVIEW_FINDINGS');
    assert.equal(ran.findingsCount, 1);
    assert.equal(ran.roles.length, 3);
    assert.equal(receivedBodies.length, 3);
    assert.deepEqual(ran.attachedSources, ['src/widget.ts']);
    assert.ok(
      receivedBodies.every((b) => String(b.messages?.[1]?.content ?? '').includes('el.focus({ preventScroll: true })')),
      'All 3 auditors must receive real source lines from ## Arquivos to prevent blind-review hallucinations',
    );
    assert.equal(ran.totals.inputTokens, 4500);
    assert.equal(ran.totals.cachedTokens, 1500);
    assert.equal(ran.totals.outputTokens, 300);
    assert.equal(ran.estimatedUsd, 0.000606);
    assert.equal(ran.totalDurationMs, 0);
    assert.ok(ran.roles.every((r) => r.durationMs === 0), 'Default nowMs fallback must yield deterministic 0ms');

    // 5b. Relógio injetável (nowMs) calcula totalDurationMs e roles[*].durationMs deterministicamente
    let tickMs = 100;
    const ranWithClock = await runContractReview({
      repositoryRoot: repo,
      force: true,
      env: { TEST_REVIEW_KEY: 'test-secret-key' },
      nowMs: () => {
        tickMs += 10.4;
        return tickMs;
      },
    });
    assert.equal(ranWithClock.totalDurationMs, 73);
    assert.ok(
      ranWithClock.roles.every((r) => Number.isInteger(r.durationMs) && r.durationMs > 0),
      `Expected positive integer role durations from injected nowMs, got: ${JSON.stringify(ranWithClock.roles.map((r) => r.durationMs))}`,
    );

    const stampPath = resolve(repo, '.harness/runtime/contract-reviewed.json');
    assert.ok(existsSync(stampPath), 'contract-reviewed.json must be written');
    assert.equal(isContractReviewedForDigest(stampPath, validContract), true);
    assert.equal(readContractReviewStamp(stampPath)?.model, 'muse-ember-1.0');

    // 6. Anti-loop por digest: segunda execução sem mudar contract.md retorna cached=true com 0 chamadas HTTP
    const cachedRes = await runContractReview({
      repositoryRoot: repo,
      env: { TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.equal(cachedRes.ok, true);
    assert.equal(cachedRes.cached, true);
    assert.equal(cachedRes.code, 'REVIEW_CACHED');
    assert.equal(receivedBodies.length, 6, 'Cached review must make zero extra HTTP calls');

    // 7. Opção 1 (1 revisão automática por ciclo de brief): editar contract.md no mesmo brief NÃO dispara 2ª rodada HTTP
    const cliPath = resolve(repo, 'lib/aegis_cli.mjs');
    const briefMetaPath = resolve(repo, '.harness/runtime/brief-meta.json');
    writeFileSync(contractPath, `${validContract}\n<!-- rev 2 (mesmo ciclo NO_BRIEF) -->\n`);
    const sameCycleOut = await execNodeAsync([cliPath, 'verify-contract', '--dry-run'], {
      cwd: repo,
      env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.ok(sameCycleOut.stdout.includes('[AEGIS][REVIEW] CACHED_CYCLE'), `Expected CACHED_CYCLE on same-brief edit, got:\n${sameCycleOut.stdout}`);
    assert.equal(receivedBodies.length, 6, 'Editing contract.md inside same brief cycle must NOT trigger cascade HTTP review');

    // Novo ciclo de brief (novo brief-meta.json): --skip-review pula, --dry-run dispara 1 nova revisão
    writeFileSync(briefMetaPath, JSON.stringify({ intent: 'demanda ciclo 2', sourceSnapshotDigest: 'snap-2' }));
    assert.equal(isContractReviewedForCycle(stampPath, briefMetaPath), false);
    const { stdout: skipOut } = await execNodeAsync([cliPath, 'verify-contract', '--dry-run', '--skip-review'], {
      cwd: repo,
      env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.ok(skipOut.includes('[AEGIS][CONTRACT] PASS [DRY-RUN]'));
    assert.equal(receivedBodies.length, 6, '--skip-review must not call review endpoint');

    const { stdout: autoOut } = await execNodeAsync([cliPath, 'verify-contract', '--dry-run'], {
      cwd: repo,
      env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.ok(autoOut.includes('[AEGIS][REVIEW] FINDINGS'), `Expected auto review output on new brief cycle, got:\n${autoOut}`);
    assert.equal(receivedBodies.length, 9, 'Auto review on new brief cycle must execute 3 parallel auditors once');
    assert.equal(isContractReviewedForCycle(stampPath, briefMetaPath), true);

    // Explicit --force re-runs even within the same brief cycle
    const { stdout: forceOut } = await execNodeAsync([cliPath, 'review-contract', '--force', '--json'], {
      cwd: repo,
      env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.equal(JSON.parse(forceOut).cached, false);
    assert.equal(receivedBodies.length, 12, '--force must bypass cycle cache');

    // 8. Hook Stop (.agents/aegis_hook.mjs): dispara revisão pré-selo em novo ciclo de brief e NÃO dispara em cascata após ajuste do contrato
    writeFileSync(briefMetaPath, JSON.stringify({ intent: 'demanda ciclo 3', sourceSnapshotDigest: 'snap-3' }));
    writeFileSync(contractPath, `${validContract}\n<!-- rev 3 -->\n`);
    const hookPath = resolve(repo, '.agents/aegis_hook.mjs');
    const runStop = async (extra = {}) => {
      const { stdout } = await execNodeAsync([hookPath], {
        cwd: repo,
        env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
        input: JSON.stringify({
          hookEventName: 'Stop',
          terminationReason: 'NO_TOOL_CALL',
          executionNum: 0,
          continuationActive: false,
          ...extra,
        }),
      });
      return JSON.parse(stdout);
    };

    const firstStop = await runStop();
    assert.equal(firstStop.decision, 'continue', `Expected Stop hook to surface findings once, got: ${JSON.stringify(firstStop)}`);
    assert.deepEqual(Object.keys(firstStop).sort(), ['decision', 'reason'], `Stop hook must emit only protojson fields, got: ${JSON.stringify(firstStop)}`);
    assert.equal('code' in firstStop, false);
    assert.equal('fixHint' in firstStop, false);
    assert.ok(firstStop.reason.includes('[CONTRACT_REVIEW_FINDINGS]') && firstStop.reason.includes('| Ação:'));
    assert.equal(receivedBodies.length, 15);

    // Mesmo editando contract.md após reconciliar os achados no mesmo ciclo, Stop fica silencioso (zero cascata!)
    writeFileSync(contractPath, `${validContract}\n<!-- rev 4 pós-achados no mesmo ciclo -->\n`);
    const secondStop = await runStop();
    assert.equal(secondStop.decision, undefined, 'Second Stop within same brief cycle must stay silent even after contract edits');
    assert.equal(receivedBodies.length, 15);

    // 9. `./aegis status` reporta contractReviewed=true e diagnóstico contractReview
    const { stdout: statusOut } = await execNodeAsync([cliPath, 'status'], {
      cwd: repo,
      env: { ...process.env, AEGIS_ROOT: repo, TEST_REVIEW_KEY: 'test-secret-key' },
    });
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.contractReviewed, true);
    assert.equal(statusJson.diagnostics.contractReview.enabled, true);
    assert.equal(statusJson.diagnostics.contractReview.apiKeyPresent, true);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(repo, { recursive: true, force: true });
  }
});

async function withLocalEnvFixture(fn) {
  const repo = makeTempRepo();
  const { server, endpoint, receivedBodies } = await startMockReviewServer();
  writeFileSync(resolve(repo, '.harness/runtime/contract.md'), validContract);
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
    sourceRoots: ['src'],
    typecheckCommand: null,
    lintCommand: null,
    testCommand: null,
    contractReview: {
      enabled: true,
      endpoint,
      model: 'muse-ember-1.0',
      effort: 'max',
      apiKeyEnv: 'TEST_REVIEW_KEY',
      autoOnDryRun: true,
    },
  }, null, 2)}\n`);
  try {
    await fn({ repo, receivedBodies });
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(repo, { recursive: true, force: true });
  }
}

test('AC-1: Fallback para .harness/local.env quando env não define apiKeyEnv', async () => {
  await withLocalEnvFixture(async ({ repo, receivedBodies }) => {
    writeFileSync(resolve(repo, '.harness/local.env'), 'TEST_REVIEW_KEY="test-secret-key"\n');
    const ran = await runContractReview({ repositoryRoot: repo, env: {} });
    assert.equal(ran.ok, true);
    assert.equal(ran.code, 'REVIEW_FINDINGS');
    assert.equal(receivedBodies.length, 3);
  });
});

test('AC-2: Precedência de env sobre .harness/local.env', async () => {
  await withLocalEnvFixture(async ({ repo, receivedBodies }) => {
    writeFileSync(resolve(repo, '.harness/local.env'), 'TEST_REVIEW_KEY=wrong-key\n');
    assert.equal(resolveReviewApiKey(repo, { TEST_REVIEW_KEY: 'test-secret-key' }, 'TEST_REVIEW_KEY'), 'test-secret-key');
    const ran = await runContractReview({
      repositoryRoot: repo,
      env: { TEST_REVIEW_KEY: 'test-secret-key' },
    });
    assert.equal(ran.ok, true);
    assert.equal(receivedBodies.length, 3);
  });
});

test('AC-3: Isolamento exclusivo a apiKeyEnv e parsing de formato .env', async () => {
  await withLocalEnvFixture(async ({ repo }) => {
    writeFileSync(resolve(repo, '.harness/local.env'), [
      '# comentário inicial',
      '',
      'OTHER_SECRET=should-not-leak',
      "export TEST_REVIEW_KEY='test-secret-key' # inline comment",
    ].join('\n') + '\n');
    assert.equal(resolveReviewApiKey(repo, {}, 'TEST_REVIEW_KEY'), 'test-secret-key');
    assert.equal(process.env['OTHER_SECRET'], undefined, 'Keys from .harness/local.env must never be injected into process.env');
    assert.equal(resolveReviewApiKey(repo, {}, 'UNCONFIGURED_KEY'), '');
  });
});

test('AC-4: Rejeição fail-closed de symlink em .harness/local.env', async () => {
  await withLocalEnvFixture(async ({ repo, receivedBodies }) => {
    const localEnvPath = resolve(repo, '.harness/local.env');
    const externalSecretPath = resolve(tmpdir(), `aegis-external-secret-${process.pid}.env`);
    writeFileSync(externalSecretPath, 'TEST_REVIEW_KEY=test-secret-key\n');
    symlinkSync(externalSecretPath, localEnvPath);
    try {
      const skipped = await runContractReview({ repositoryRoot: repo, env: {} });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.code, 'REVIEW_API_KEY_MISSING');
      assert.equal(receivedBodies.length, 0);
    } finally {
      rmSync(localEnvPath, { force: true });
      rmSync(externalSecretPath, { force: true });
    }
  });
});

test('AC-5: Diagnóstico em inspectHarnessDiagnostics / ./aegis status', async () => {
  await withLocalEnvFixture(async ({ repo }) => {
    writeFileSync(resolve(repo, '.harness/local.env'), 'TEST_REVIEW_KEY=test-secret-key\n');
    const prevKey = process.env['TEST_REVIEW_KEY'];
    delete process.env['TEST_REVIEW_KEY'];
    try {
      const diag = inspectHarnessDiagnostics(repo);
      assert.equal(diag.contractReview?.apiKeyPresent, true);
      assert.equal(diag.notes.some((n) => n.includes('TEST_REVIEW_KEY')), false);
    } finally {
      if (prevKey !== undefined) process.env['TEST_REVIEW_KEY'] = prevKey;
    }

    const cliPath = resolve(repo, 'lib/aegis_cli.mjs');
    const cleanEnv = { ...process.env, AEGIS_ROOT: repo };
    delete cleanEnv.TEST_REVIEW_KEY;
    const { stdout: statusLocalEnvOut } = await execNodeAsync([cliPath, 'status'], {
      cwd: repo,
      env: cleanEnv,
    });
    const statusLocalEnvJson = JSON.parse(statusLocalEnvOut);
    assert.equal(statusLocalEnvJson.diagnostics.contractReview.apiKeyPresent, true);
    assert.equal(
      statusLocalEnvJson.diagnostics.notes.some((n) => n.includes('TEST_REVIEW_KEY')),
      false,
      'Diagnostics notes must not warn about missing key when .harness/local.env provides it',
    );
  });
});
