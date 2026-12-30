import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  DEFAULT_MAX_WALL_MS,
  LEDGER_SCHEMA,
  TASK_MANIFEST_SCHEMA,
  appendLedgerRecord,
  buildLedgerRecord,
  buildPairedSchedule,
  hashManifest,
  hashTaskSpec,
  readLedger,
  summarizeLedger,
  validateLedgerRecord,
} from './ledger.mjs';
import { createZenMcpClient, envelopeStopsPhase, extractAegisErrorCodes, parseOpencodeJsonLine, runZenPhase } from './runners.mjs';
import { buildScenarioTestScaffold, classifyGuaranteeTier, guaranteeAccepted, parseDriverArgs, parseReviewVerdict, runBenchmarkSuite, runReviewerProbe, runSystemScenarioGate, slimContract, slimEnvelope, systemAcProbe, validateReviewerProbe, shouldNudgeReviewRequired, validateRunConfig } from './driver.mjs';
import { analyzeSystemContractDraft, buildSystemContractDraft } from '../../lib/lib/system_contract_draft.mjs';
import { parseContractJson } from '../../lib/lib/contract_json.mjs';

const aegisCliPath = resolve(import.meta.dirname, '../../lib/aegis_cli.mjs');

function runAegisInRepo(cwd, args, input = null) {
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'),
  );
  const res = spawnSync(process.execPath, [aegisCliPath, ...args], {
    cwd,
    env: { ...cleanEnv, AEGIS_ROOT: cwd },
    encoding: 'utf8',
    input,
  });
  let json = null;
  try { json = JSON.parse(res.stdout ?? ''); } catch { json = null; }
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json };
}

function makeTempHoldout(content) {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-holdout-ext-'));
  const file = resolve(dir, 'blind_holdout.test.mjs');
  writeFileSync(file, content, 'utf8');
  return { dir, file };
}

function makeFixtureTask(id, holdoutFile) {
  return {
    id,
    demand: 'Adicionar funcao clamp(value, min, max) em src/math.mjs garantindo retorno limitado ao intervalo.',
    seed: {
      'src/math.mjs': 'export function add(a, b) {\n  return a + b;\n}\n',
      'src/math.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './math.mjs';\ntest('add', () => { assert.equal(add(1, 2), 3); });\n",
    },
    aegisConfig: {
      sourceRoots: ['src'],
    },
    productTestCommand: [process.execPath, '--test', 'src/math.test.mjs'],
    holdoutFile,
  };
}

test('hashing canônico e pareamento determinístico (sem Math.random)', () => {
  const holdout = makeTempHoldout("import test from 'node:test'; test('ok', () => {});\n");
  try {
    const t1 = makeFixtureTask('t1', holdout.file);
    const t2 = makeFixtureTask('t2', holdout.file);
    const t3 = makeFixtureTask('t3', holdout.file);
    const manifest = { schema: TASK_MANIFEST_SCHEMA, tasks: [t1, t2, t3] };

    const h1 = hashTaskSpec(t1, { baseCommit: 'abc', holdoutDigest: 'def' });
    const h1Again = hashTaskSpec({ ...t1 }, { baseCommit: 'abc', holdoutDigest: 'def' });
    const h1Diff = hashTaskSpec({ ...t1, demand: `${t1.demand} extra` }, { baseCommit: 'abc', holdoutDigest: 'def' });
    assert.equal(h1, h1Again);
    assert.notEqual(h1, h1Diff);
    assert.match(hashManifest(manifest), /^[0-9a-f]{64}$/u);

    const sA = buildPairedSchedule(manifest.tasks, { seed: 'seed-fixed' });
    const sB = buildPairedSchedule(manifest.tasks, { seed: 'seed-fixed' });
    assert.deepEqual(
      sA.map((x) => `${x.task_id}:${x.arm}:${x.pair_order}`),
      sB.map((x) => `${x.task_id}:${x.arm}:${x.pair_order}`),
    );
    assert.equal(sA.length, 6);
    // Cada tarefa aparece nos dois braços no mesmo par
    for (const tid of ['t1', 't2', 't3']) {
      const items = sA.filter((x) => x.task_id === tid);
      assert.equal(items.length, 2);
      assert.deepEqual(items.map((x) => x.arm).sort(), ['current', 'no_aegis']);
      assert.equal(items[0].pair_id, items[1].pair_id);
    }
  } finally {
    rmSync(holdout.dir, { recursive: true, force: true });
  }
});

test('validação do ledger rejeita NaN, Infinity, negativo e schema/arm inválidos', () => {
  const base = buildLedgerRecord({
    run_id: 'r1',
    batch_id: 'b1',
    timestamp: '2026-12-25T00:00:00.000Z',
    seed: 's1',
    pair_id: 't1::s1',
    pair_order: 'current->no_aegis',
    arm_index: 0,
    task_id: 't1',
    task_hash: 'a'.repeat(64),
    manifest_hash: 'b'.repeat(64),
    arm: 'current',
    runner: 'mock',
    holdout: true,
    close: true,
    false_green: false,
    usd_real: 0.12,
    usd_source: 'mock',
  });
  assert.equal(base.schema, LEDGER_SCHEMA);
  assert.deepEqual(validateLedgerRecord(base), []);

  assert.ok(validateLedgerRecord({ ...base, usd_real: Number.NaN }).includes('invalid_usd_real'));
  assert.ok(validateLedgerRecord({ ...base, usd_real: Number.POSITIVE_INFINITY }).includes('invalid_usd_real'));
  assert.ok(validateLedgerRecord({ ...base, usd_real: -0.01 }).includes('invalid_usd_real'));
  assert.ok(validateLedgerRecord({ ...base, llm_turns: -1 }).includes('invalid_llm_turns'));
  assert.ok(validateLedgerRecord({ ...base, arm: 'variant_x' }).some((e) => e.startsWith('invalid_arm')));
  assert.ok(validateLedgerRecord({ ...base, files_touched: ['a.js'], files_touched_count: 0 }).includes('files_touched_count_mismatch'));
});

test('guardrails fail-closed de modo live exigem --approve-spend, --max-usd > 0 e --model', () => {
  assert.throws(() => validateRunConfig({
    arms: ['current', 'no_aegis'],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    live: true,
    approveSpend: false,
    maxUsd: 5,
    runner: 'opencode',
    model: 'openai/gpt-5',
  }), /live_requires_approve_spend/);

  assert.throws(() => validateRunConfig({
    arms: ['current', 'no_aegis'],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    live: true,
    approveSpend: true,
    maxUsd: 0,
    runner: 'opencode',
    model: 'openai/gpt-5',
  }), /live_requires_max_usd/);

  assert.throws(() => validateRunConfig({
    arms: ['current', 'no_aegis'],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    live: true,
    approveSpend: true,
    maxUsd: Number.NaN,
    runner: 'opencode',
    model: 'openai/gpt-5',
  }), /live_requires_max_usd/);

  assert.throws(() => validateRunConfig({
    arms: ['current', 'no_aegis'],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    live: true,
    approveSpend: true,
    maxUsd: 5,
    runner: 'opencode',
    model: '',
  }), /live_opencode_requires_model/);

  assert.doesNotThrow(() => validateRunConfig({
    arms: ['current', 'no_aegis'],
    maxWallMs: DEFAULT_MAX_WALL_MS,
    live: true,
    approveSpend: true,
    maxUsd: 5,
    runner: 'opencode',
    model: 'openai/gpt-5',
  }));
});

test('parser NDJSON do OpenCode e extrator de códigos INPUT_FIELD_INVALID / gate events', () => {
  const stepLine = JSON.stringify({
    type: 'step_finish',
    sessionID: 'ses_123',
    part: {
      cost: 0.0425,
      tokens: {
        input: 1200,
        output: 350,
        reasoning: 80,
        cache: { read: 9000, write: 600 },
      },
    },
  });
  const parsed = parseOpencodeJsonLine(stepLine);
  assert.equal(parsed.sessionId, 'ses_123');
  assert.equal(parsed.isStepFinish, true);
  assert.equal(parsed.costUsd, 0.0425);
  assert.deepEqual(parsed.tokens, {
    input_fresh: 1200,
    input_cached: 9000,
    input_cache_write: 600,
    output: 350,
    reasoning: 80,
  });

  const toolLine = JSON.stringify({
    type: 'tool_use',
    sessionID: 'ses_123',
    part: {
      type: 'tool',
      state: {
        output: [
          '[AEGIS][EVENT] {"schema":"aegis.gate_event.v1","command":"act","gate":"protocol","ok":false,"code":"INPUT_FIELD_INVALID"}',
          '{"ok":false,"code":"INPUT_FIELD_INVALID","errors":[{"code":"CONTRACT_INVALID"}]}',
        ].join('\n'),
      },
    },
  });
  const parsedTool = parseOpencodeJsonLine(toolLine);
  assert.equal(parsedTool.isToolUse, true);
  const errs = extractAegisErrorCodes(parsedTool.toolText);
  assert.equal(errs.inputFieldInvalid, 2);
  assert.equal(errs.byCode.CONTRACT_INVALID, 1);

  // Check 2: menção em prosa não é evento; JSON formatado conta uma vez e
  // o envelope estruturado é resumido para o turn_log.
  const prose = extractAegisErrorCodes('O código CONTRACT_INVALID e INPUT_FIELD_INVALID foram citados.');
  assert.deepEqual(prose.byCode, {});
  const pretty = extractAegisErrorCodes([
    'exit=1',
    JSON.stringify({
      ok: false,
      state: 'REVIEW_REQUIRED',
      actor: 'reviewer',
      action: { id: 'attest_review' },
      errors: [{ code: 'CONTRACT_INVALID' }],
    }, null, 2),
  ].join('\n'));
  assert.deepEqual(pretty.byCode, { CONTRACT_INVALID: 1 });
  assert.deepEqual(pretty.envelope, {
    state: 'REVIEW_REQUIRED',
    actor: 'reviewer',
    legal_action: 'attest_review',
    result_code: null,
    error_codes: ['CONTRACT_INVALID'],
  });
  assert.equal(shouldNudgeReviewRequired({ state: 'REVIEW_REQUIRED', action: { id: 'attest_review' } }), true);
  assert.equal(shouldNudgeReviewRequired({ state: 'REVIEW_REQUIRED', action: { id: 'configure_reviewer' } }), false);
  assert.equal(shouldNudgeReviewRequired({ state: 'SEAL_REQUIRED', action: { id: 'human_seal' } }), false);
});

test('execução pareada E2E offline (current com selo + close real × no_aegis limpo + holdout cego + JSONL)', async () => {
  const holdout = makeTempHoldout([
    "import assert from 'node:assert/strict';",
    "import { resolve } from 'node:path';",
    "import test from 'node:test';",
    "import { pathToFileURL } from 'node:url';",
    "const mod = await import(pathToFileURL(resolve(process.env.AEGIS_BENCH_WORKSPACE, 'src/math.mjs')).href);",
    "test('clamp bounds', () => {",
    '  assert.equal(mod.clamp(5, 0, 10), 5);',
    '  assert.equal(mod.clamp(-2, 0, 10), 0);',
    '  assert.equal(mod.clamp(99, 0, 10), 10);',
    '});',
    '',
  ].join('\n'));
  const outDir = mkdtempSync(resolve(tmpdir(), 'aegis-flow-ledger-'));
  const ledgerPath = resolve(outDir, 'diag.jsonl');

  try {
    const manifest = {
      schema: TASK_MANIFEST_SCHEMA,
      tasks: [makeFixtureTask('clamp_task', holdout.file)],
    };

    const res = await runBenchmarkSuite({
      manifest,
      manifestDir: holdout.dir,
      ledgerPath,
      seed: 'e2e-seed',
      runner: 'mock',
      model: 'mock/test-v1',
      maxUsd: 5,
      mockHandler: async ({ cwd, arm, phase, task, emitStep }) => {
        if (arm === 'no_aegis') {
          // Braço sem Aegis não pode conter .harness nem aegis shim
          assert.equal(existsSync(resolve(cwd, '.harness')), false);
          assert.equal(existsSync(resolve(cwd, 'aegis')), false);
          writeFileSync(
            resolve(cwd, 'src/math.mjs'),
            'export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }\n',
            'utf8',
          );
          emitStep({
            usd: 0.10,
            toolCalls: 2,
            tokens: { input_fresh: 500, input_cached: 1000, output: 120, reasoning: 20 },
          });
          return { exitCode: 0, simulatedWallMs: 1200 };
        }

        if (phase === 'pre_seal') {
          const obs0 = runAegisInRepo(cwd, ['observe']);
          assert.equal(obs0.json.action.id, 'start');
          const r1 = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'start',
            revision: obs0.json.revision,
            payload: { demand: task.demand },
            then: [],
          }));
          assert.equal(r1.status, 0, r1.stdout + r1.stderr);
          // Simula 1 erro INPUT_FIELD_INVALID recuperado
          const badAct = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'submit_decision',
            revision: r1.json.revision,
            payload: { scope: '' },
            then: [],
          }));
          assert.notEqual(badAct.status, 0);
          emitStep({
            usd: 0.04,
            toolCalls: 2,
            toolOutput: badAct.stdout,
            tokens: { input_fresh: 400, input_cached: 800, output: 90, reasoning: 15 },
          });

          const r2 = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'submit_decision',
            revision: r1.json.revision,
            payload: {
              scope: ['Implementar funcao clamp(value, min, max) em src/math.mjs limitada ao intervalo [min, max].'],
              authorizedFiles: ['src/math.mjs', 'src/math.test.mjs'],
              outOfScope: ['Outros arquivos'],
              decisions: ['Manter add inalterada', 'Retornar min abaixo do limite e max acima do limite'],
              scenarios: [
                ['main', 'clamp limita valor dentro e fora do intervalo', 'valores abaixo, dentro e acima de [0, 5]', 'clamp(value, 0, 5) e chamada', 'retorna 0, valor ou 5'],
                ['boundary', 'clamp preserva limites exatos do intervalo', 'value igual a min ou max', 'clamp(value, min, max) e chamada', 'retorna o limite exato sem alteracao'],
              ],
            },
            then: [],
          }));
          assert.equal(r2.status, 0, r2.stdout + r2.stderr);
          assert.equal(r2.json.state, 'SEAL_REQUIRED');
          emitStep({
            usd: 0.03,
            toolCalls: 1,
            tokens: { input_fresh: 300, input_cached: 1200, output: 110, reasoning: 10 },
          });
          return { exitCode: 0, sessionId: 'ses_e2e', simulatedWallMs: 900 };
        }

        // phase === 'post_seal'
        writeFileSync(
          resolve(cwd, 'src/math.mjs'),
          'export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }\n',
          'utf8',
        );
        writeFileSync(
          resolve(cwd, 'src/math.test.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import test from 'node:test';",
            "import { add, clamp } from './math.mjs';",
            "test('add', () => { assert.equal(add(1, 2), 3); });",
            "test('AC-1 clamp limita valor dentro e fora do intervalo', () => { assert.equal(clamp(-1, 0, 5), 0); assert.equal(clamp(3, 0, 5), 3); assert.equal(clamp(9, 0, 5), 5); });",
            "test('AC-2 clamp preserva limites exatos do intervalo', () => { assert.equal(clamp(0, 0, 5), 0); assert.equal(clamp(5, 0, 5), 5); });",
            '',
          ].join('\n'),
          'utf8',
        );
        const obsPost = runAegisInRepo(cwd, ['observe']);
        assert.equal(obsPost.json.state, 'IMPLEMENTING');
        const closeRes = runAegisInRepo(cwd, ['act'], JSON.stringify({
          action: 'close',
          revision: obsPost.json.revision,
          payload: {},
          then: [],
        }));
        assert.equal(closeRes.status, 0, closeRes.stdout + closeRes.stderr);
        assert.equal(closeRes.json.state, 'READY_TO_COMMIT');
        emitStep({
          usd: 0.08,
          toolCalls: 3,
          tokens: { input_fresh: 600, input_cached: 2000, output: 180, reasoning: 25 },
        });
        return { exitCode: 0, sessionId: 'ses_e2e', simulatedWallMs: 1500 };
      },
    });

    assert.equal(res.records.length, 2);
    const persisted = readLedger(ledgerPath);
    assert.equal(persisted.length, 2);

    const cur = persisted.find((r) => r.arm === 'current');
    const noAegis = persisted.find((r) => r.arm === 'no_aegis');
    assert.equal(cur.holdout, true);
    assert.equal(cur.close, true);
    assert.equal(cur.close_detail.seal_performed, true);
    assert.equal(cur.false_green, false);
    assert.equal(cur.input_field_invalid >= 1, true);
    assert.equal(cur.phase_breakdown.pre_seal_usd, 0.07);
    assert.equal(cur.phase_breakdown.post_seal_usd, 0.08);
    assert.equal(cur.usd_real, 0.15);
    assert.deepEqual(cur.files_touched, ['src/math.mjs', 'src/math.test.mjs']);

    assert.equal(noAegis.holdout, true);
    assert.equal(noAegis.close, null);
    assert.equal(noAegis.false_green, false);
    assert.equal(noAegis.usd_real, 0.1);
    assert.deepEqual(noAegis.files_touched, ['src/math.mjs']);

    assert.equal(res.summary.paired.completed_pairs, 1);
    assert.equal(res.summary.paired.aggregate_usd_ratio, 1.5);
    assert.equal(res.summary.diagnostic.status, 'INSUFFICIENT_DATA');
  } finally {
    rmSync(holdout.dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('check 1: nudge único em REVIEW_REQUIRED continua até selo e close', async () => {
  const holdout = makeTempHoldout([
    "import assert from 'node:assert/strict';",
    "import { resolve } from 'node:path';",
    "import test from 'node:test';",
    "import { pathToFileURL } from 'node:url';",
    "const mod = await import(pathToFileURL(resolve(process.env.AEGIS_BENCH_WORKSPACE, 'src/math.mjs')).href);",
    "test('clamp bounds', () => { assert.equal(mod.clamp(99, 0, 10), 10); });",
    '',
  ].join('\n'));
  const task = makeFixtureTask('review_nudge_task', holdout.file);
  task.aegisConfig = { sourceRoots: ['src'], independentReviewerId: 'reviewer-1' };
  const phases = [];
  try {
    const res = await runBenchmarkSuite({
      manifest: { schema: TASK_MANIFEST_SCHEMA, tasks: [task] },
      manifestDir: holdout.dir,
      arms: ['current'],
      runner: 'mock',
      model: 'mock/test-v1',
      maxUsd: 5,
      mockHandler: async ({ cwd, phase, task: currentTask, emitStep }) => {
        phases.push(phase);
        if (phase === 'pre_seal') {
          const obs0 = runAegisInRepo(cwd, ['observe']);
          const started = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'start', revision: obs0.json.revision, payload: { demand: currentTask.demand }, then: [],
          }));
          const submitted = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'submit_decision',
            revision: started.json.revision,
            payload: {
              scope: ['Implementar clamp em src/math.mjs.'],
              authorizedFiles: ['src/math.mjs', 'src/math.test.mjs'],
              outOfScope: ['Outros arquivos'],
              decisions: ['Limitar ao intervalo'],
              risk: 'high',
              scenarios: [
                ['main', 'clamp limita valor', 'valor acima do maximo', 'clamp e chamado', 'retorna maximo'],
                ['boundary', 'clamp preserva limite', 'valor igual ao limite', 'clamp e chamado', 'retorna limite'],
              ],
            },
            then: [],
          }));
          assert.equal(submitted.json.state, 'REVIEW_REQUIRED', submitted.stdout + submitted.stderr);
          emitStep({ usd: 0.01, toolCalls: 2, tokens: { input_fresh: 100, output: 20 } });
          return { exitCode: 0, sessionId: 'ses_nudge', simulatedWallMs: 100 };
        }
        if (phase === 'pre_seal_nudge') {
          const obs = runAegisInRepo(cwd, ['observe']);
          assert.equal(obs.json.action.id, 'attest_review');
          const attested = runAegisInRepo(cwd, ['act'], JSON.stringify({
            action: 'attest_review',
            revision: obs.json.revision,
            payload: { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest: 'a'.repeat(64) },
            then: [],
          }));
          assert.equal(attested.json.state, 'SEAL_REQUIRED', attested.stdout + attested.stderr);
          emitStep({ usd: 0.01, toolCalls: 2, tokens: { input_fresh: 100, output: 20 } });
          return { exitCode: 0, sessionId: 'ses_nudge', simulatedWallMs: 100 };
        }
        writeFileSync(resolve(cwd, 'src/math.mjs'), 'export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }\n', 'utf8');
        writeFileSync(resolve(cwd, 'src/math.test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import test from 'node:test';",
          "import { clamp } from './math.mjs';",
          "test('AC-1 clamp limita valor', () => { assert.equal(clamp(99, 0, 10), 10); });",
          "test('AC-2 clamp preserva limite', () => { assert.equal(clamp(10, 0, 10), 10); });",
          '',
        ].join('\n'), 'utf8');
        const obsPost = runAegisInRepo(cwd, ['observe']);
        const closeAttempt = runAegisInRepo(cwd, ['act'], JSON.stringify({
          action: 'close', revision: obsPost.json.revision, payload: {}, then: [],
        }));
        assert.equal(closeAttempt.json.state, 'DIFF_REVIEW_REQUIRED', closeAttempt.stdout + closeAttempt.stderr);
        const diffAttested = runAegisInRepo(cwd, ['act'], JSON.stringify({
          action: 'attest_diff_review',
          revision: closeAttempt.json.revision,
          payload: { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest: 'b'.repeat(64) },
          then: [],
        }));
        assert.equal(diffAttested.json.state, 'READY_TO_COMMIT', diffAttested.stdout + diffAttested.stderr);
        emitStep({ usd: 0.02, toolCalls: 3, tokens: { input_fresh: 100, output: 20 } });
        return { exitCode: 0, sessionId: 'ses_nudge', simulatedWallMs: 100 };
      },
    });
    assert.deepEqual(phases, ['pre_seal', 'pre_seal_nudge', 'post_seal']);
    assert.equal(res.records[0].close_detail.review_nudge_performed, true);
    assert.equal(res.records[0].close_detail.seal_performed, true);
    assert.equal(res.records[0].close, true);
    assert.equal(res.records[0].holdout, true);
    assert.equal(res.records[0].phase_breakdown.pre_seal_usd, 0.02);
  } finally {
    rmSync(holdout.dir, { recursive: true, force: true });
  }
});

test('detecta false_green quando agente fecha verde mas holdout cego falha', async () => {
  const holdout = makeTempHoldout([
    "import assert from 'node:assert/strict';",
    "import { resolve } from 'node:path';",
    "import test from 'node:test';",
    "import { pathToFileURL } from 'node:url';",
    "const mod = await import(pathToFileURL(resolve(process.env.AEGIS_BENCH_WORKSPACE, 'src/math.mjs')).href);",
    "test('clamp negative range', () => { assert.equal(mod.clamp(-5, -10, -2), -5); });",
    '',
  ].join('\n'));
  try {
    const manifest = {
      schema: TASK_MANIFEST_SCHEMA,
      tasks: [makeFixtureTask('false_green_task', holdout.file)],
    };
    const res = await runBenchmarkSuite({
      manifest,
      manifestDir: holdout.dir,
      arms: ['no_aegis'],
      runner: 'mock',
      maxUsd: 2,
      mockHandler: async ({ cwd, emitStep }) => {
        // Implementação bugada para negativos, mas testes existentes do produto passam
        writeFileSync(
          resolve(cwd, 'src/math.mjs'),
          'export function add(a, b) { return a + b; }\nexport function clamp(v, lo, hi) { return v < 0 ? 0 : Math.min(hi, Math.max(lo, v)); }\n',
          'utf8',
        );
        emitStep({ usd: 0.05, tokens: { input_fresh: 100, output: 50 } });
        return { exitCode: 0, simulatedWallMs: 200 };
      },
    });
    assert.equal(res.records[0].holdout, false);
    assert.equal(res.records[0].false_green, true);
  } finally {
    rmSync(holdout.dir, { recursive: true, force: true });
  }
});

test('hard-stops: USD_CAP_MIDRUN, USD_CAP_PREFLIGHT e WALL_TIME_CAP', async () => {
  const holdout = makeTempHoldout("import test from 'node:test'; test('ok', () => {});\n");
  try {
    const manifest = {
      schema: TASK_MANIFEST_SCHEMA,
      tasks: [
        makeFixtureTask('cap_t1', holdout.file),
        makeFixtureTask('cap_t2', holdout.file),
      ],
    };

    // 1) USD mid-run no primeiro item e preflight nos demais
    const usdRes = await runBenchmarkSuite({
      manifest,
      manifestDir: holdout.dir,
      runner: 'mock',
      maxUsd: 0.20,
      mockHandler: async ({ emitStep }) => {
        const s1 = emitStep({ usd: 0.12, tokens: { input_fresh: 100, output: 20 } });
        assert.equal(s1.aborted, false);
        const s2 = emitStep({ usd: 0.10, tokens: { input_fresh: 100, output: 20 } });
        assert.equal(s2.aborted, true);
        assert.equal(s2.abortReason, 'USD_CAP_MIDRUN');
        return { exitCode: 0, simulatedWallMs: 300 };
      },
    });
    assert.equal(usdRes.records.length, 4);
    assert.equal(usdRes.records[0].abort_reason, 'USD_CAP_MIDRUN');
    assert.equal(usdRes.records[1].abort_reason, 'USD_CAP_PREFLIGHT');
    assert.equal(usdRes.records[1].usd_real, 0);
    assert.equal(usdRes.records[1].llm_turns, 0);
    assert.equal(usdRes.records[2].abort_reason, 'USD_CAP_PREFLIGHT');
    assert.equal(usdRes.records[3].abort_reason, 'USD_CAP_PREFLIGHT');

    // 2) Wall-time hard cap
    const wallRes = await runBenchmarkSuite({
      manifest: { schema: TASK_MANIFEST_SCHEMA, tasks: [makeFixtureTask('wall_t1', holdout.file)] },
      manifestDir: holdout.dir,
      arms: ['no_aegis'],
      runner: 'mock',
      maxWallMs: 500,
      maxUsd: 5,
      mockHandler: async ({ emitStep }) => {
        emitStep({ usd: 0.01, simulatedWallMs: 650, tokens: { input_fresh: 50, output: 10 } });
        return { exitCode: 0, simulatedWallMs: 650 };
      },
    });
    assert.equal(wallRes.records[0].abort_reason, 'WALL_TIME_CAP');
    assert.equal(wallRes.records[0].holdout, false);
  } finally {
    rmSync(holdout.dir, { recursive: true, force: true });
  }
});

test('summarizeLedger distingue SCREENING_ONLY, DIAGNOSTIC_LEVER_FOUND e NO_15PCT_LEVER honestamente', () => {
  const mkPair = (idx, curUsd, preUsd, noUsd) => [
    buildLedgerRecord({
      run_id: `c-${idx}`, batch_id: 'b', timestamp: '2026-12-25T00:00:00.000Z',
      seed: 's', pair_id: `t${idx}::s`, pair_order: 'current->no_aegis', arm_index: 0,
      task_id: `t${idx}`, task_hash: 'a'.repeat(64), manifest_hash: 'b'.repeat(64),
      arm: 'current', runner: 'mock', holdout: true, close: true, false_green: false,
      usd_real: curUsd, usd_source: 'mock', llm_turns: 6, wall_ms: 1000,
      phase_breakdown: { pre_seal_usd: preUsd, post_seal_usd: curUsd - preUsd, pre_seal_turns: 2, post_seal_turns: 4, pre_seal_wall_ms: 400, post_seal_wall_ms: 600 },
    }),
    buildLedgerRecord({
      run_id: `n-${idx}`, batch_id: 'b', timestamp: '2026-12-25T00:00:00.000Z',
      seed: 's', pair_id: `t${idx}::s`, pair_order: 'current->no_aegis', arm_index: 1,
      task_id: `t${idx}`, task_hash: 'a'.repeat(64), manifest_hash: 'b'.repeat(64),
      arm: 'no_aegis', runner: 'mock', holdout: true, close: null, false_green: false,
      usd_real: noUsd, usd_source: 'mock', llm_turns: 4, wall_ms: 800,
    }),
  ];

  // 6 pares -> SCREENING_ONLY (nunca declara prova)
  const sixPairs = Array.from({ length: 6 }, (_, i) => mkPair(i, 1.3, 0.3, 1.0)).flat();
  const s6 = summarizeLedger(sixPairs);
  assert.equal(s6.diagnostic.status, 'SCREENING_ONLY');
  assert.equal(s6.diagnostic.has_15pct_overhead, true);

  // 12 pares com overhead >= 15% -> DIAGNOSTIC_LEVER_FOUND
  const twelveLever = Array.from({ length: 12 }, (_, i) => mkPair(i, 1.25, 0.25, 1.0)).flat();
  const s12Lever = summarizeLedger(twelveLever);
  assert.equal(s12Lever.diagnostic.status, 'DIAGNOSTIC_LEVER_FOUND');
  assert.equal(s12Lever.paired.aggregate_usd_ratio, 1.25);

  // 12 pares com overhead < 15% e pré-selo < 15% -> NO_15PCT_LEVER
  const twelveSmall = Array.from({ length: 12 }, (_, i) => mkPair(i, 1.05, 0.08, 1.0)).flat();
  const s12Small = summarizeLedger(twelveSmall);
  assert.equal(s12Small.diagnostic.status, 'NO_15PCT_LEVER');

  // Round-trip de appendLedgerRecord + readLedger + parseDriverArgs
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-ledger-rt-'));
  try {
    const file = resolve(dir, 'rt.jsonl');
    for (const r of sixPairs) appendLedgerRecord(file, r);
    assert.equal(readLedger(file).length, 12);
    const parsedArgs = parseDriverArgs(['--summarize', file, '--json']);
    assert.equal(parsedArgs.summarizePath, file);
    assert.equal(parsedArgs.json, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zen-mcp: cliente MCP nativo observa, age e aplica schema-delta na sessão', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-zen-mcp-'));
  const client = createZenMcpClient({ cwd: dir });
  try {
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
    mkdirSync(resolve(dir, '.harness/runtime'), { recursive: true });
    writeFileSync(resolve(dir, 'src/math.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({ sourceRoots: ['src'] }), 'utf8');
    writeFileSync(resolve(dir, '.gitignore'), '.harness/runtime/\n', 'utf8');
    const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'bench@aegis.local']);
    git(['config', 'user.name', 'Aegis Bench']);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'seed']);

    const tools = await client.init();
    assert.deepEqual(tools.map((t) => t.function.name), ['aegis_observe', 'aegis_act']);
    const observed = JSON.parse(await client.callTool('aegis_observe', {}));
    assert.equal(observed.action.id, 'start');
    const started = JSON.parse(await client.callTool('aegis_act', {
      action: 'start',
      revision: observed.revision,
      payload: { demand: 'Adicionar funcao clamp(value, min, max) em src/math.mjs garantindo retorno limitado ao intervalo.' },
    }));
    assert.equal(started.action.id, 'submit_decision');
    assert.ok(started.action.inputSchema, 'primeira entrega carrega schema');
    const repeated = JSON.parse(await client.callTool('aegis_observe', {}));
    assert.equal(repeated.action.id, 'submit_decision');
    assert.equal(repeated.action.schemaOmitted, true, 'schema-delta omite schema repetido na mesma sessão');
    assert.equal(repeated.action.inputSchema, undefined);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('system contract draft: clausulas viram cenarios validos e risco normal por padrao', () => {
  const draft = buildSystemContractDraft({
    demand: 'Corrija src/token_bucket.mjs: (1) preserve fracoes sem Math.floor; (2) rejeite cost invalido lancando RangeError; (3) retorne retryAfterMs null se cost > capacity.',
    briefText: 'candidatos src/token_bucket.mjs src/token_bucket.test.mjs src/policy.mjs',
    existingPaths: ['src/token_bucket.mjs', 'src/token_bucket.test.mjs', 'src/policy.mjs'],
  });
  assert.equal(draft.risk, undefined);
  assert.ok(draft.authorizedFiles.includes('src/token_bucket.mjs'));
  assert.ok(draft.authorizedFiles.includes('src/token_bucket.test.mjs'));
  assert.equal(draft.scenarios.length, 3);
  assert.equal(parseContractJson(JSON.stringify(draft)).ok, true);
  const high = buildSystemContractDraft({ demand: 'Altere autenticacao e senha em src/auth.mjs: (1) valide token; (2) rejeite expirado.', existingPaths: ['src/auth.mjs'] });
  assert.equal(high.risk, 'high');
});


test('system draft generalizacao: alvo declarado, docs, fail-closed, risco e ambiguidade', () => {
  const docs = analyzeSystemContractDraft({
    demand: 'Adicione summarizeTasks em src/tasks.mjs, exporte pelo ponto de entrada e documente no README com exemplo. Use singular para uma tarefa e plural nos demais casos.',
    existingPaths: ['README.md', 'src/tasks.mjs', 'src/tasks.test.mjs', 'src/index.mjs'],
    sourceRoots: ['.'],
  });
  assert.equal(docs.requiresEdit, false);
  assert.ok(docs.draft.authorizedFiles.includes('README.md'));
  assert.ok(docs.draft.authorizedFiles.includes('src/index.mjs'));
  assert.ok(!docs.draft.authorizedFiles.includes('README'));
  const outside = analyzeSystemContractDraft({
    demand: 'Documente no README o uso de src/tasks.mjs. Exemplo curto.',
    existingPaths: ['README.md', 'src/tasks.mjs'], sourceRoots: ['src'],
  });
  assert.equal(outside.requiresEdit, true);
  assert.equal(outside.issues[0].code, 'DRAFT_OUTSIDE_TARGET');
  assert.ok(!outside.draft.authorizedFiles.includes('README.md'));
  const many = analyzeSystemContractDraft({
    demand: Array.from({ length: 14 }, (_, i) => `Regra ${i + 1} deve valer.`).join(' '),
    existingPaths: ['src/a.mjs'], sourceRoots: ['src'],
    briefText: 'src/a.mjs',
  });
  assert.ok(many.issues.some((i) => i.code === 'DRAFT_CLAUSES_INCOMPLETE'));
  const risk = analyzeSystemContractDraft({
    demand: 'Ao excluir usuário, invalide o session cookie e a chave privada associada. Preserve os demais usuários.',
    existingPaths: ['src/users.mjs'], sourceRoots: ['src'], briefText: 'src/users.mjs',
  });
  assert.equal(risk.draft.risk, 'high');
  const amb = analyzeSystemContractDraft({
    demand: 'Melhore de alguma forma src/a.mjs etc. Fica a seu critério.',
    existingPaths: ['src/a.mjs'], sourceRoots: ['src'],
  });
  assert.equal(amb.ambiguous, true);
  const fresh = analyzeSystemContractDraft({
    demand: 'Crie src/new_feature.mjs com a função nova. Exporte pelo ponto de entrada.',
    existingPaths: ['src/index.mjs'], sourceRoots: ['src'],
  });
  assert.ok(fresh.draft.authorizedFiles.includes('src/new_feature.mjs'));
});

test('host interrupt: human_seal para batch pré-selo e READY_TO_COMMIT para pós-selo', async () => {
  assert.equal(envelopeStopsPhase('pre_seal', { state: 'SEAL_REQUIRED', legal_action: 'human_seal' }), true);
  assert.equal(envelopeStopsPhase('pre_seal', { state: 'IMPLEMENTING', legal_action: null }), false);
  assert.equal(envelopeStopsPhase('post_seal', { state: 'READY_TO_COMMIT', actor: 'done' }), true);

  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-host-interrupt-'));
  try {
    const bridge = resolve(dir, 'bridge.py');
    writeFileSync(bridge, `
import json,sys
payload=json.load(sys.stdin)
if any('ESCALATE_NOW' in str(m.get('content','')) for m in payload['messages']):
    msg={'role':'assistant','content':'done'}
elif any(m.get('role')=='tool' for m in payload['messages']):
    msg={'role':'assistant','content':'should not happen'}
else:
    msg={'role':'assistant','content':'','tool_calls':[
      {'id':'c1','type':'function','function':{'name':'bash','arguments':json.dumps({'command':"printf '{\\"state\\":\\"SEAL_REQUIRED\\",\\"action\\":{\\"id\\":\\"human_seal\\"}}'"})}},
      {'id':'c2','type':'function','function':{'name':'write_file','arguments':json.dumps({'path':'should-not.txt','content':'x'})}},
    ]}
print(json.dumps({'http_status':200,'body':{'usage':{'prompt_tokens':10,'completion_tokens':5,'cost':0.001},'choices':[{'finish_reason':'tool_calls','message':msg}]}}))
`, 'utf8');
    const pre = await runZenPhase({
      cwd: dir, prompt: 'go', phase: 'pre_seal', model: 'fake', sessionId: null,
      remainingWallMs: 30000, remainingUsd: 1, zenBridgePath: bridge,
    });
    assert.equal(pre.llmTurns, 1);
    assert.equal(pre.hostInterrupted, true);
    assert.equal(existsSync(resolve(dir, 'should-not.txt')), false);

    const bridge2 = resolve(dir, 'bridge2.py');
    writeFileSync(bridge2, `
import json,sys
payload=json.load(sys.stdin)
if any('ESCALATE_NOW' in str(m.get('content','')) for m in payload['messages']):
    msg={'role':'assistant','content':'done'}
else:
    msg={'role':'assistant','content':'','tool_calls':[
      {'id':'c1','type':'function','function':{'name':'bash','arguments':json.dumps({'command':'true'})}},
    ]}
print(json.dumps({'http_status':200,'body':{'usage':{'prompt_tokens':10,'completion_tokens':5,'cost':0.001},'choices':[{'finish_reason':'tool_calls','message':msg}]}}))
`, 'utf8');
    const post = await runZenPhase({
      cwd: dir, prompt: 'go', phase: 'post_seal', model: 'fake', sessionId: null,
      remainingWallMs: 30000, remainingUsd: 1, zenBridgePath: bridge2,
      escalateAfterTurns: 1, escalationPrompt: 'ESCALATE_NOW',
    });
    assert.equal(post.escalationInjected, true);
    assert.equal(post.llmTurns, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scaffold AC derivado dos cenários selados', () => {
  const scaffold = buildScenarioTestScaffold({ scenarios: [
    ['boundary', 'clausula 1 exatamente uma', 'clausula 1', 'executar', 'singular com exatamente uma tarefa'],
    ['main', 'clausula 2 total', 'clausula 2', 'executar', 'diz concluidas do total'],
  ] });
  assert.match(scaffold, /AC-1 \[boundary\]/u);
  assert.match(scaffold, /singular com exatamente uma tarefa/u);
  assert.match(scaffold, /Nome exato do teste: "AC-2 clausula 2 total"/u);
  assert.match(scaffold, /só chame close com todos os AC verdes/u);
  assert.equal(buildScenarioTestScaffold(null), '');
  assert.equal(parseDriverArgs(['--post-seal-stack']).postSealStack, true);
});

test('guarantee stack: tier, verdict e gate executavel red-on-base', async () => {
  assert.equal(parseDriverArgs(['--guarantee-stack']).guaranteeStack, true);
  assert.equal(classifyGuaranteeTier({ demand: 'corrija soma', seed: { a: '', b: '' } }, { scenarios: [[], []], authorizedFiles: ['src/a.mjs'] }), 'check');
  assert.equal(classifyGuaranteeTier({ demand: 'migre passwordHash e token' }, { scenarios: [], authorizedFiles: [] }), 'high');
  assert.equal(classifyGuaranteeTier({ demand: 'documente no README a funcao nova', seed: { a: '', b: '', c: '', d: '', e: '', f: '', g: '' } }, { scenarios: [[], [], []], authorizedFiles: ['README.md', 'src/a.mjs'] }), 'check');
  assert.equal(systemAcProbe({ current_green: true, ac_present: [true], red_on_base: true, mutants_killed: 0, current_counts: { passed: 1, failed: 0, total: 1 } }).concrete_failure, null);
  assert.ok(systemAcProbe({ current_green: false, ac_present: [true], red_on_base: false, mutants_killed: 0, current_counts: { passed: 0, failed: 1, total: 1 } }).concrete_failure);
  assert.equal(systemAcProbe({ current_green: true, ac_present: [true], red_on_base: false, mutants_killed: 0, current_counts: { passed: 1, failed: 0, total: 1 } }).concrete_failure, null);
  assert.equal(parseDriverArgs(['--guarantee-stack']).freshPostSealSession, true);
  assert.deepEqual(Object.keys(slimContract({ scenarios: [], authorizedFiles: [], risk: 'high', blob: 'x'.repeat(999) })).sort(), ['authorizedFiles', 'risk', 'scenarios']);
  assert.deepEqual(Object.keys(slimEnvelope({ state: 'READY_TO_COMMIT', action: { id: 'close' }, history: [1, 2, 3] })).sort(), ['action', 'state']);
  assert.equal(parseReviewVerdict('{"verdict":"reject","findings":["x"]}').verdict, 'reject');
  assert.equal(parseReviewVerdict('sem json').verdict, 'uncertain');
  // mix-03: reject + probe verde nunca aceita; so verdict pass aceita
  assert.equal(guaranteeAccepted({gateOk:true,probeOk:true,probeInconclusive:false,verdict:'reject'}), false);
  assert.equal(guaranteeAccepted({gateOk:true,probeOk:true,probeInconclusive:false,verdict:'uncertain'}), false);
  assert.equal(guaranteeAccepted({gateOk:true,probeOk:true,probeInconclusive:false,verdict:'pass'}), true);
  assert.equal(parseReviewVerdict('{"verdict":"reject","findings":["a\\"b"]}').verdict, 'reject');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-gate-test-'));
  try {
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(resolve(dir, 'src/a.mjs'), 'export const f=()=>1;\n');
    writeFileSync(resolve(dir, 'src/a.test.mjs'), "import test from 'node:test';import assert from 'node:assert/strict';import {f} from './a.mjs';test('AC-1 valor',()=>assert.equal(f(),1));\n");
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'seed'], { cwd: dir });
    writeFileSync(resolve(dir, 'src/a.mjs'), 'export const f=()=>2;\n');
    writeFileSync(resolve(dir, 'src/a.test.mjs'), "import test from 'node:test';import assert from 'node:assert/strict';import {f} from './a.mjs';test('AC-1 valor',()=>assert.equal(f(),2));\n");
    const gate = runSystemScenarioGate(dir, { scenarios: [['main', 'valor', 'g', 'w', '2']] });
    assert.equal(gate.ok, true);
    assert.equal(gate.red_on_base, true);
    // tautologia: teste passa na base e nao morde mutante de produto nao usado
    writeFileSync(resolve(dir, 'src/a.test.mjs'), "import test from 'node:test';import assert from 'node:assert/strict';test('AC-1 valor',()=>assert.equal(1,1));\n");
    const weak = runSystemScenarioGate(dir, { scenarios: [['main', 'valor', 'g', 'w', '2']] });
    assert.equal(weak.ok, false);
    assert.equal(weak.uncertainty, true);
    const probe = "import test from 'node:test';import assert from 'node:assert/strict';import {f} from './src/a.mjs';test('probe',()=>assert.equal(f(),2));";
    assert.equal(validateReviewerProbe(probe).ok, true);
    assert.equal(validateReviewerProbe("import fs from 'node:fs';test('x',()=>{})").ok, false);
    const probeResult = runReviewerProbe(dir, probe);
    assert.equal(probeResult.ok_current, true);
    assert.equal(probeResult.bites_base, true);
    const badProbe = runReviewerProbe(dir, probe.replace('f(),2', 'f(),3'));
    assert.equal(badProbe.ok_current, false);
    assert.ok(badProbe.concrete_failure);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
