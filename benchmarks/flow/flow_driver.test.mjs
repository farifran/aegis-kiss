import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { extractAegisErrorCodes, parseOpencodeJsonLine } from './runners.mjs';
import { parseDriverArgs, runBenchmarkSuite, validateRunConfig } from './driver.mjs';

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
