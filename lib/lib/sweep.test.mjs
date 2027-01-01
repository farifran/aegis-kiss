import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { applyStructuredEdits, checkSweepIntegrity, countNonNullAssertions } from './sweep/integrity.mjs';
import { executeSweepCommand, parseSweepArgs } from './sweep/index.mjs';
import { attributeProofErrors, buildSweepUnits, runSweep, splitPointsIntoSubunits } from './sweep/engine.mjs';
import { createFakeRobot, parseRobotEdits, resolveRobotConfig } from './sweep/robot.mjs';
import { needsLargerHeap, parseChildJson, LINT_HEAP_MB } from './sweep/deterministic.mjs';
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
  assert.deepEqual(parseRobotEdits('{"nope":true}'), []);
  assert.deepEqual(parseRobotEdits(''), []);
  assert.deepEqual(parseRobotEdits('{"edits":['), []);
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
    assert.deepEqual(parseSweepArgs(['--demand', 'd.json', '--root', '/tmp/x', '--no-robot', '--json', '--budget-tokens', '3012532', '--budget-usd', '0.4', '--budget-ms', '840000']), {
      demand: 'd.json', root: '/tmp/x', noRobot: true, robot: null, json: true, out: null,
      budgetTokens: 3012532, budgetUsd: 0.4, budgetMs: 840000,
    });
    assert.throws(() => parseSweepArgs(['--nope']), /unknown_argument/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: leva com erro entre arquivos isola e mantém o arquivo que passa sozinho', async () => {
  const root = writeFixture({
    'cloud.ts': 'export const x = "BAD";\n',
    'analysis.test.ts': 'import { x } from "./cloud";\nexport const y = "BAD";\n',
  });
  try {
    const robot = createFakeRobot((messages) => {
      const text = JSON.stringify(messages);
      if (text.includes('cloud.ts')) return { edits: [{ old: 'BAD', new: 'GOOD' }] };
      return { edits: [{ old: 'BAD', new: 'GOOD' }] };
    });
    const points = () => {
      const out = [];
      if (readFileSync(resolve(root, 'cloud.ts'), 'utf8').includes('BAD')) {
        out.push({ file: 'cloud.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' });
      }
      if (readFileSync(resolve(root, 'analysis.test.ts'), 'utf8').includes('BAD')) {
        out.push({ file: 'analysis.test.ts', line: 2, column: 1, type: 'grep', message: 'BAD', context: '' });
      }
      return { ok: true, points: out, elapsedMs: 1 };
    };
    const report = await runSweep({
      demand: { ...BASE_DEMAND, concurrency: 2 },
      root,
      robot,
      detect: points,
      proveCheap: async (_root, unit) => {
        const cloud = readFileSync(resolve(root, 'cloud.ts'), 'utf8');
        const test = readFileSync(resolve(root, 'analysis.test.ts'), 'utf8');
        const errors = [];
        if (cloud.includes('GOOD')) {
          errors.push({ file: 'analysis.test.ts', line: 1, type: 'TS2322', message: 'cloud edit broke analysis.test.ts' });
        }
        const watched = new Set([...(unit.files || []), 'analysis.test.ts', 'cloud.ts']);
        const pointCount = points().points.filter((p) => watched.has(p.file) && (unit.files || []).includes(p.file)).length;
        return { ok: errors.length === 0, pointCount, tscErrors: errors };
      },
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'cloud.ts'), 'utf8').includes('BAD'), true);
    assert.equal(readFileSync(resolve(root, 'analysis.test.ts'), 'utf8').includes('GOOD'), true);
    assert.ok(report.robot.units.some((u) => u.files.includes('analysis.test.ts') && u.fixed > 0));
    assert.ok(report.robot.calls <= 4);
    const attributed = attributeProofErrors(
      [{ file: 'analysis.test.ts', line: 1, type: 'TS2322', message: 'broke' }],
      ['cloud.ts'],
      root,
    );
    assert.equal(attributed[0].attributedTo, 'cloud.ts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: budgetGuard não trata como sem progresso uma leva ainda não isolada', async () => {
  const root = writeFixture({
    'keep.ts': 'BAD\n',
    'drop.ts': 'BAD\n',
  });
  try {
    const robot = createFakeRobot((messages) => {
      const text = JSON.stringify(messages);
      if (text.includes('keep.ts')) return { edits: [{ old: 'BAD', new: 'GOOD' }], totalTokens: 40 };
      return { edits: [{ old: 'BAD', new: 'BROKEN' }], totalTokens: 40 };
    });
    const detect = () => {
      const out = [];
      for (const file of ['keep.ts', 'drop.ts']) {
        if (readFileSync(resolve(root, file), 'utf8').includes('BAD')) {
          out.push({ file, line: 1, column: 1, type: 'grep', message: 'BAD', context: '' });
        }
      }
      return { ok: true, points: out, elapsedMs: 1 };
    };
    const report = await runSweep({
      demand: { ...BASE_DEMAND, budget: { tokens: 100, noProgressWaves: 2 }, concurrency: 2 },
      root,
      robot,
      detect,
      proveCheap: async (_r, unit) => {
        const drop = readFileSync(resolve(root, 'drop.ts'), 'utf8');
        const errors = drop.includes('BROKEN') || (unit.files || []).includes('drop.ts') && drop.includes('BROKEN')
          ? [{ file: 'drop.ts', line: 1, type: 'TS2322', message: 'broken' }]
          : [];
        const pointCount = detect().points.filter((p) => (unit.files || []).includes(p.file)).length;
        const jointBroken = drop.includes('BROKEN');
        return { ok: errors.length === 0 && !jointBroken, pointCount, tscErrors: errors };
      },
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'keep.ts'), 'utf8').includes('GOOD'), true);
    assert.equal(report.robot.resolvedPoints >= 1, true);
    assert.notEqual(report.robot.stoppedReason, 'budgetGuard: gasto 80 sem progresso: parar logo');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: arquivo grande vira subunidades de até 8 pontos', () => {
  const points = Array.from({ length: 10 }, (_, i) => ({
    file: 'cloud.ts', line: i + 1, column: 1, type: 'grep', message: 'BAD',
  }));
  const units = splitPointsIntoSubunits('cloud.ts', points);
  assert.equal(units.length, 2);
  assert.equal(units[0].pointCount, 8);
  assert.equal(units[1].pointCount, 2);
  assert.equal(units[0].lineStart, 1);
  assert.equal(units[1].lineStart, 9);
});

test('sweep: nova tentativa recebe o erro exato inclusive de arquivo dependente', async () => {
  const root = writeFixture({
    'cloud.ts': 'export const x = "BAD";\n',
    'analysis.test.ts': 'import { x } from "./cloud";\nexport const y = 1;\n',
  });
  try {
    const robot = createFakeRobot((messages, call) => {
      if (call === 1) return { edits: [{ old: 'BAD', new: 'BROKEN' }] };
      return { edits: [{ old: 'BROKEN', new: 'GOOD' }] };
    });
    const report = await runSweep({
      demand: BASE_DEMAND,
      root,
      robot,
      detect: () => ({
        ok: true,
        points: readFileSync(resolve(root, 'cloud.ts'), 'utf8').includes('GOOD')
          ? []
          : [{ file: 'cloud.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' }],
        elapsedMs: 1,
      }),
      proveCheap: async () => {
        const cloud = readFileSync(resolve(root, 'cloud.ts'), 'utf8');
        if (cloud.includes('BROKEN')) {
          return {
            ok: false,
            pointCount: 1,
            tscErrors: [{
              file: 'analysis.test.ts', line: 1, type: 'TS2322',
              message: 'exact dependent boom', attributedTo: 'cloud.ts',
            }],
          };
        }
        return { ok: true, pointCount: cloud.includes('GOOD') ? 0 : 1, tscErrors: [] };
      },
      proveFull: async () => ({ ok: true, results: [] }),
    });
    const repairPrompt = JSON.stringify(robot.prompts[1] || []);
    assert.match(repairPrompt, /exact dependent boom/);
    assert.match(repairPrompt, /analysis\.test\.ts/);
    assert.equal(readFileSync(resolve(root, 'cloud.ts'), 'utf8').includes('GOOD'), true);
    assert.equal(report.robot.units[0].status, 'kept_after_repair');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: troca de sanitização é rejeitada e marcada para revisão humana', async () => {
  const root = writeFixture({
    'render/dom.ts': 'template.innerHTML = sanitize(html);\nconst x = "BAD";\n',
  });
  try {
    const robot = createFakeRobot(() => ({
      edits: [{ old: 'template.innerHTML = sanitize(html);', new: 'new DOMParser().parseFromString(html, "text/html");' }],
    }));
    const report = await runSweep({
      demand: BASE_DEMAND,
      root,
      robot,
      detect: () => ({
        ok: true,
        points: [{ file: 'render/dom.ts', line: 2, column: 1, type: 'grep', message: 'BAD', context: '' }],
        elapsedMs: 1,
      }),
      proveCheap: async () => ({ ok: true, pointCount: 1, tscErrors: [] }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'render/dom.ts'), 'utf8').includes('innerHTML'), true);
    assert.equal(report.robot.humanReview[0].reason, 'sanitization_mechanism_changed');
    assert.equal(checkSweepIntegrity(
      'render/dom.ts',
      'template.innerHTML = sanitize(html);\n',
      'new DOMParser().parseFromString(html, "text/html");\n',
    ), 'sanitization_mechanism_changed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: JSON vazio ou truncado não derruba a varredura e --out grava o parcial', async () => {
  assert.equal(parseChildJson('').reason, 'passe_filho_json_vazio');
  assert.equal(parseChildJson('{"ok":true').reason, 'passe_filho_json_truncado');
  assert.equal(parseChildJson('{"ok":true}').ok, true);

  const root = writeFixture({ 'src.ts': 'export const x = "BAD";\n' });
  const out = resolve(root, 'partial.json');
  try {
    const robot = createFakeRobot(() => ({ content: '' }));
    const report = await runSweep({
      demand: BASE_DEMAND,
      root,
      robot,
      detect: () => ({
        ok: true,
        points: [{ file: 'src.ts', line: 1, column: 1, type: 'grep', message: 'BAD', context: '' }],
        elapsedMs: 1,
      }),
      proveCheap: async () => ({ ok: true, pointCount: 1, tscErrors: [] }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(report.ok, true);
    assert.equal(report.robot.calls >= 1, true);
    assert.ok(Array.isArray(report.robot.humanReview));

    const demandPath = resolve(root, 'demand.json');
    writeFileSync(demandPath, '{');
    const failed = await executeSweepCommand(['--demand', demandPath, '--root', root, '--no-robot', '--out', out], { cwd: root });
    assert.equal(failed.ok, false);
    assert.equal(failed.partial, true);
    const saved = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(saved.partial, true);
    assert.ok(saved.error);
    assert.ok(saved.robot);
    process.exitCode = 0;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: arquivo grande em grupo de dependentes ainda vira subunidades', () => {
  const root = writeFixture({
    'cloud.ts': 'export const x = 1;\n',
    'analysis.test.ts': 'import { x } from "./cloud";\nexport const y = x;\n',
  });
  try {
    const points = [
      ...Array.from({ length: 10 }, (_, i) => ({
        file: 'cloud.ts', line: i + 1, column: 1, type: 'TS2532', message: 'undefined',
      })),
      { file: 'analysis.test.ts', line: 2, column: 1, type: 'TS2532', message: 'undefined' },
    ];
    const units = buildSweepUnits(root, points);
    const cloudUnits = units.filter((u) => u.files.includes('cloud.ts'));
    assert.equal(cloudUnits.length, 2);
    assert.equal(cloudUnits[0].pointCount, 8);
    assert.equal(cloudUnits[1].pointCount, 2);
    assert.ok(units.some((u) => u.files.includes('analysis.test.ts')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: non-null assertion nova é rejeitada e marcada para revisão', async () => {
  assert.equal(countNonNullAssertions('const x = a !== b;'), 0);
  assert.equal(countNonNullAssertions('const x = arr[0]!;'), 1);
  const root = writeFixture({
    'src.ts': 'const xs = ["a"];\nconst x = xs[0];\n',
  });
  try {
    const robot = createFakeRobot(() => ({
      edits: [{ old: 'const x = xs[0];', new: 'const x = xs[0]!;' }],
    }));
    const report = await runSweep({
      demand: {
        ...BASE_DEMAND,
        detector: { kind: 'tsc' },
        forbidNonNullAssertion: true,
        nonNullAssertionReviewThreshold: 0,
      },
      root,
      robot,
      detect: () => ({
        ok: true,
        points: [{ file: 'src.ts', line: 2, column: 11, type: 'TS2532', message: 'undefined', context: '' }],
        elapsedMs: 1,
      }),
      proveCheap: async () => ({ ok: true, pointCount: 0, tscErrors: [] }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'src.ts'), 'utf8').includes('xs[0]!'), false);
    assert.ok(report.robot.humanReview.some((h) => h.reason === 'added_non_null_assertion'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sweep: unidade que aumenta pontos é revertida e guarda de teste é rejeitada', async () => {
  const root = writeFixture({
    'a.test.ts': 'const BAD = 1;\nexpect(BAD).toBe(1);\n',
  });
  try {
    const robot = createFakeRobot(() => ({
      edits: [{ old: 'expect(BAD).toBe(1);', new: 'if (BAD) {\nexpect(BAD).toBe(1);\n}' }],
    }));
    const report = await runSweep({
      demand: BASE_DEMAND,
      root,
      robot,
      detect: () => ({
        ok: true,
        points: [{ file: 'a.test.ts', line: 1, column: 7, type: 'grep', message: 'BAD', context: '' }],
        elapsedMs: 1,
      }),
      proveCheap: async () => ({ ok: true, pointCount: 1, filePointCount: 1, tscErrors: [] }),
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root, 'a.test.ts'), 'utf8').includes('if (BAD)'), false);
    assert.ok(report.robot.units[0].status.startsWith('integrity:test_assertion_guarded'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const root2 = writeFixture({ 'b.ts': 'BAD\n' });
  try {
    const robot = createFakeRobot(() => ({ edits: [{ old: 'BAD', new: 'BAD BAD' }] }));
    const report = await runSweep({
      demand: BASE_DEMAND,
      root: root2,
      robot,
      detect: () => {
        const n = (readFileSync(resolve(root2, 'b.ts'), 'utf8').match(/BAD/g) || []).length;
        return {
          ok: true,
          points: Array.from({ length: n }, (_, i) => ({ file: 'b.ts', line: 1, column: i + 1, type: 'grep', message: 'BAD', context: '' })),
          elapsedMs: 1,
        };
      },
      proveCheap: async () => {
        const n = (readFileSync(resolve(root2, 'b.ts'), 'utf8').match(/BAD/g) || []).length;
        return { ok: true, pointCount: n, filePointCount: n, tscErrors: [] };
      },
      proveFull: async () => ({ ok: true, results: [] }),
    });
    assert.equal(readFileSync(resolve(root2, 'b.ts'), 'utf8'), 'BAD\n');
    assert.equal(report.robot.units[0].status.startsWith('reverted:'), true);
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }
});

test('sweep: detectores registrados e heap do lote', () => {
  assert.deepEqual(listDetectorKinds(), ['eslint', 'tsc', 'grep', 'ast', 'test-failures']);
  assert.equal(LINT_HEAP_MB, 6144);
  assert.equal(needsLargerHeap(2 * 1024 * 1024 * 1024), true);
  assert.equal(needsLargerHeap(6 * 1024 * 1024 * 1024), false);
  assert.equal(needsLargerHeap(NaN), true);
});
