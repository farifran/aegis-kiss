import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  buildCandidateLadder,
  createBatchSession,
  inferOccurrence,
  isDiscardedTypeText,
  projectPipelineMs,
  rangesOverlap,
  runLintBatch,
} from './lint_batch.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-lint-batch-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = resolve(root, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
    module: 'esnext', moduleResolution: 'bundler', types: [],
  },
  include: ['**/*.ts'],
});

// AC-1 lote padrão: cast contextual vira o tipo do parâmetro e o any some.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'src.ts': [
      'export function takes(x: string): string { return x; }',
      'export function run(value: string): string {',
      '  return takes(value as any);',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const session = createBatchSession(root);
    assert.equal(session.ok, true);
    const ts = loadTypeScript();
    const found = session.programs[0];
    const program = found.service.getProgram();
    const sf = program.getSourceFile(resolve(root, 'src.ts'));
    const checker = program.getTypeChecker();
    let anyNode = null;
    const visit = (n) => {
      if (n.kind === ts.SyntaxKind.AnyKeyword) anyNode = n;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    assert.ok(anyNode);
    const occ = {
      kind: 'cast', node: anyNode, recordAny: false, apparentUsable: true, emptyObjectCast: false,
    };
    const inferred = inferOccurrence(ts, checker, occ, sf);
    assert.ok(inferred.some((x) => x.text === 'string'), JSON.stringify(inferred));
    const result = runLintBatch({ root, isolate: 'statement' });
    assert.equal(result.ok, true);
    const out = readFileSync(resolve(root, 'src.ts'), 'utf8');
    assert.equal(out.includes('as any'), false, out);
    assert.equal(/\bany\b/.test(out), false, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-2 Record<string, any> vira unknown; innerHTML vazio vira replaceChildren;
// disable não usado some. Fronteira: texto vazio e tipo descartável.
{
  assert.equal(isDiscardedTypeText(''), true);
  assert.equal(isDiscardedTypeText('any'), true);
  assert.equal(isDiscardedTypeText('{}'), true);
  assert.equal(isDiscardedTypeText(null), true);
  assert.equal(isDiscardedTypeText('Habit'), false);
  assert.equal(rangesOverlap({ start: 0, end: 2 }, { start: 2, end: 4 }), false);
  assert.equal(rangesOverlap({ start: 0, end: 3 }, { start: 2, end: 4 }), true);
  assert.equal(rangesOverlap(null, { start: 0, end: 1 }), false);

  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'src.ts': [
      'export const shards: Record<string, any> = {};',
      'export function paint(el: HTMLElement): void {',
      '  el.innerHTML = \'\';',
      '}',
      '// eslint-disable-next-line no-new-func',
      'export const n = 1;',
      '',
    ].join('\n'),
  });
  try {
    const result = runLintBatch({ root });
    assert.equal(result.ok, true);
    const out = readFileSync(resolve(root, 'src.ts'), 'utf8');
    assert.equal(out.includes('Record<string, any>'), false, out);
    assert.equal(out.includes('innerHTML'), false, out);
    assert.equal(out.includes('replaceChildren()'), true, out);
    assert.equal(out.includes('eslint-disable-next-line'), false, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-3 isolamento: um unknown que quebra o arquivo não reverte o cast bom
// em outra função do mesmo arquivo.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'src.ts': [
      'export function takes(x: string): string { return x; }',
      'export function good(value: string): string {',
      '  return takes(value as any);',
      '}',
      'export function bad(): string {',
      '  const n: any = 1;',
      '  return n;',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runLintBatch({ root, isolate: 'statement' });
    assert.equal(result.ok, true);
    const out = readFileSync(resolve(root, 'src.ts'), 'utf8');
    assert.equal(out.includes('takes(value as any)'), false, out);
    assert.equal(/takes\(value as any\)/.test(out), false, out);
    assert.equal(out.includes('function good'), true, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-4 escada mined inclui as unknown as T; projeção 840s reprova estouro.
{
  const ladder = buildCandidateLadder(
    { kind: 'cast', recordAny: false, apparentUsable: false, emptyObjectCast: true },
    [{ text: 'AppState', source: 'contextual', rung: 'infer' }],
    { mined: true },
  );
  assert.ok(ladder.some((c) => c.rung === 'as-unknown-as' && c.typeText === 'AppState'));
  assert.ok(ladder.some((c) => c.asUnknownAs && c.typeText === 'Record<string, unknown>'));
  const under = projectPipelineMs({ deterministicMs: 120_000, remainingWarnings: 10 });
  assert.equal(under.overBudget, false);
  assert.equal(under.budgetMs, 840_000);
  const over = projectPipelineMs({ deterministicMs: 200_000, remainingWarnings: 300 });
  assert.equal(over.overBudget, true);
  const zero = projectPipelineMs({ deterministicMs: 90_000, remainingWarnings: 0 });
  assert.equal(zero.robotMs, 0);
  assert.equal(zero.totalMs, 90_000);
  const invalid = projectPipelineMs({ deterministicMs: Number.NaN, remainingWarnings: Number.POSITIVE_INFINITY });
  assert.equal(invalid.remainingWarnings, 0);
}

console.log('lint_batch: ok');
