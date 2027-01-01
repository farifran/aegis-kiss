import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { applyStructuredEdits, checkSweepIntegrity } from './sweep/integrity.mjs';
import { parseSweepArgs } from './sweep/index.mjs';
import { buildSweepUnits, runSweep } from './sweep/engine.mjs';
import { createFakeRobot, parseRobotEdits, resolveRobotConfig } from './sweep/robot.mjs';
import { needsLargerHeap, LINT_HEAP_MB } from './sweep/deterministic.mjs';
import { listDetectorKinds } from './sweep/detectors.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-sweep-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = resolve(root, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

function fakeDetect(pointsByCall) {
  let i = 0;
  return () => {
    const points = pointsByCall[Math.min(i, pointsByCall.length - 1)] || [];
    i += 1;
    return { ok: true, points, elapsedMs: 1 };
  };
}

const BASE_DEMAND = {
  id: 'fixture',
  instruction: 'Replace BAD with GOOD in the listed files.',
  detector: { kind: 'grep', options: { pattern: 'BAD' } },
  proof: { cheap: { detector: true, tsc: false }, full: [] },
  budget: { tokens: 10_000, noProgressWaves: 2 },
  concurrency: 1,
};

test('AC-1 varredura genérica', async () => {
  const root = writeFixture({
    'src.ts': 'export const x = "BAD";\n',
  });
  try {
    const report = await runSweep({
      demand: { ...BASE_DEMAND, deterministicPass: { kind: 'lint-no-explicit-any' } },
      root,
      noRobot: true,
      detect: fakeDetect([
        [{ file: 'src.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' }],
        [{ file: 'src.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' }],
        [{ file: 'src.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' }],
      ]),
      runDeterministic: async () => ({ ok: true, origin: 'fixture', elapsedMs: 2 }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(report.points.beforeDeterministic, 1);
    assert.equal(report.points.afterDeterministic, 1);
    assert.equal(report.robot.stoppedReason, 'no_robot');
    assert.ok(report.stages.detectBefore);
    assert.ok(report.stages.deterministic);
    assert.ok(report.stages.fullProof);
    assert.equal(report.deterministicPass, 'lint-no-explicit-any');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AC-2 integridade', () => {
  assert.equal(
    checkSweepIntegrity('src.ts', 'const x = 1;\n', 'const x = 1; // eslint-disable-next-line\n'),
    'added_eslint_disable',
  );
  assert.equal(
    checkSweepIntegrity('src.ts', 'const x = 1;\n', 'const x = 1; // @ts-ignore\n'),
    'added_ts_suppression',
  );
  assert.equal(checkSweepIntegrity('eslint.config.mjs', 'a', 'b'), 'forbidden_path');
  assert.equal(checkSweepIntegrity('tsconfig.json', '{}', '{"strict":false}'), 'forbidden_path');
  const skipped = checkSweepIntegrity('a.test.ts', 'it("a", () => {});\n', 'it.skip("a", () => {});\n');
  assert.equal(skipped, 'added_test_skip');
  const deleted = checkSweepIntegrity('a.test.ts', 'it("a", () => {});\nit("b", () => {});\n', 'it("a", () => {});\n');
  assert.equal(deleted, 'deleted_test');
});

test('AC-3 prova quebrada', async () => {
  const root = writeFixture({
    'src.ts': 'export const x = "BAD";\n',
  });
  try {
    let proofs = 0;
    const robot = createFakeRobot([
      { edits: [{ old: 'BAD', new: 'BROKEN' }] },
      { edits: [{ old: 'BROKEN', new: 'STILL' }] },
    ]);
    const report = await runSweep({
      demand: BASE_DEMAND,
      root,
      robot,
      detect: fakeDetect([
        [{ file: 'src.ts', line: 1, column: 18, type: 'grep', message: 'BAD', context: '' }],
        [{ file: 'src.ts', line: 1, column: 18, type: 'grep', message: 'BAD', context: '' }],
        [{ file: 'src.ts', line: 1, column: 18, type: 'grep', message: 'BAD', context: '' }],
      ]),
      proveCheap: async () => {
        proofs += 1;
        return { ok: false, pointCount: 1, tscErrors: [{ file: 'src.ts', line: 1, type: 'TS2322', message: 'boom' }] };
      },
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'src.ts'), 'utf8'), 'export const x = "BAD";\n');
    assert.equal(report.robot.units[0].status.startsWith('reverted:'), true);
    assert.ok(proofs >= 1);
    assert.equal(robot.calls, 2);
    assert.equal(report.robot.units.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AC-4 orçamento', async () => {
  const root = writeFixture({
    'a.ts': 'BAD\n',
    'b.ts': 'BAD\n',
    'c.ts': 'BAD\n',
  });
  try {
    const points = [
      { file: 'a.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' },
      { file: 'b.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' },
      { file: 'c.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' },
    ];
    const robot = createFakeRobot([
      { edits: [], totalTokens: 50 },
      { edits: [], totalTokens: 50 },
      { edits: [], totalTokens: 50 },
    ]);
    const report = await runSweep({
      demand: { ...BASE_DEMAND, budget: { tokens: 100, noProgressWaves: 8 }, concurrency: 1 },
      root,
      robot,
      detect: () => ({ ok: true, points, elapsedMs: 1 }),
      proveCheap: async () => ({ ok: true, pointCount: 1, tscErrors: [] }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.match(String(report.robot.stoppedReason), /budgetGuard/);
    assert.ok(report.robot.calls >= 1);
    assert.ok(report.robot.calls < 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: edição estruturada exige âncora única', () => {
  const once = applyStructuredEdits('aa X bb', [{ old: 'X', new: 'Y' }]);
  assert.equal(once.content, 'aa Y bb');
  assert.equal(once.applied, 1);
  const missing = applyStructuredEdits('aa', [{ old: 'Z', new: 'Y' }]);
  assert.equal(missing.failed, 1);
  const amb = applyStructuredEdits('X and X', [{ old: 'X', new: 'Y' }]);
  assert.equal(amb.failures[0], 'anchor_ambiguous');
  assert.equal(applyStructuredEdits('', null).failed, 1);
});

test('sweep: robô fake não loga chave e parseia JSON', () => {
  const cfg = resolveRobotConfig({ apiKeyEnv: 'OPENCODE_API_KEY' }, { OPENCODE_API_KEY: 'secret-value-xyz' });
  assert.equal(cfg.apiKey, 'secret-value-xyz');
  assert.equal(cfg.model, 'glm-5.3');
  assert.equal(cfg.maxTokens, 16384);
  const edits = parseRobotEdits('```json\n{"edits":[{"old":"a","new":"b"}]}\n```');
  assert.equal(edits[0].new, 'b');
  assert.throws(() => parseRobotEdits('{"nope":true}'), /missing_edits_array/);
});

test('sweep: unidades agrupam por arquivo e CLI parseia flags', () => {
  const root = writeFixture({ 'a.ts': 'BAD\n', 'b.ts': 'ok\n' });
  try {
    const units = buildSweepUnits(root, [
      { file: 'a.ts', line: 1, column: 1, type: 'grep', message: 'BAD' },
      { file: 'a.ts', line: 1, column: 2, type: 'grep', message: 'BAD' },
    ]);
    assert.equal(units.length, 1);
    assert.equal(units[0].pointCount, 2);
    assert.deepEqual(parseSweepArgs(['--demand', 'd.json', '--root', '/tmp/x', '--no-robot', '--json']), {
      demand: 'd.json', root: '/tmp/x', noRobot: true, robot: null, json: true, out: null,
    });
    assert.throws(() => parseSweepArgs(['--nope']), /unknown_argument/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: detectores registrados e heap do lote', () => {
  assert.deepEqual(listDetectorKinds(), ['eslint', 'tsc', 'grep', 'ast', 'test-failures']);
  assert.equal(LINT_HEAP_MB, 6144);
  assert.equal(needsLargerHeap(2 * 1024 * 1024 * 1024), true);
  assert.equal(needsLargerHeap(6 * 1024 * 1024 * 1024), false);
  assert.equal(needsLargerHeap(NaN), true);
});
