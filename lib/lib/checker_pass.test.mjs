import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildCandidateLadder,
  createProjectPrograms,
  inferOccurrence,
  isDiscardedTypeText,
  rangesOverlap,
  runCheckerPass,
  remainingFocalList,
  createCheckerSession,
} from './checker_pass.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-checker-pass-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = resolve(root, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

function tscProve(root) {
  const local = resolve('/agent/repos/aegis-kiss/node_modules/.bin/tsc');
  const bin = spawnSync(local, ['-p', resolve(root, 'tsconfig.json'), '--noEmit', '--pretty', 'false'], {
    encoding: 'utf8', timeout: 30_000,
  });
  const diagnostics = [];
  const out = `${bin.stdout || ''}\n${bin.stderr || ''}`;
  const re = /^(.+)\((\d+),(\d+)\): error TS\d+: (.*)$/gm;
  let m;
  while ((m = re.exec(out))) {
    diagnostics.push({
      file: m[1].includes(root) ? m[1].slice(root.length + 1) : m[1],
      line: Number(m[2]), column: Number(m[3]),
      endLine: Number(m[2]), endColumn: Number(m[3]) + 1,
      message: m[4], source: 'tsc',
    });
  }
  return {
    warnings: 0,
    errors: bin.status === 0 ? 0 : diagnostics.length || 1,
    typecheckOk: bin.status === 0,
    diagnostics,
    lintTotal: 0,
  };
}

// AC-1 passe do checker: any restante com tsconfig real; checker infere
// tipo contextual usável; substitui any e a prova de tipos permanece verde.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'src.ts': [
      'export function takes(x: string): string { return x; }',
      'export function run(value: string): string {',
      '  return takes(value as any);',
      '}',
      'export function needsEl(el: HTMLElement): string { return el.tagName; }',
      'export function paint(node: HTMLElement): string {',
      '  return needsEl(node as any);',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const bundle = createProjectPrograms(root);
    assert.equal(bundle.programs.length >= 1, true);
    assert.equal(bundle.programs[0].options.noLib, undefined);
    const before = readFileSync(resolve(root, 'src.ts'), 'utf8');
    assert.ok(before.includes('as any'));
    const result = runCheckerPass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'src.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes('as any'), `ainda resta any: ${after}`);
    assert.ok(after.includes('string') || after.includes('HTMLElement'), after);
    const proof = tscProve(root);
    assert.equal(proof.typecheckOk, true, JSON.stringify(proof.diagnostics));
    assert.equal(remainingFocalList(root).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-2 tipo descartado: checker devolve any ou {} ou tipo de erro; a escada
// descarta e tenta unknown ou o próximo degrau sem aplicar any/{}.
{
  assert.equal(isDiscardedTypeText('any'), true);
  assert.equal(isDiscardedTypeText('{}'), true);
  assert.equal(isDiscardedTypeText('error'), true);
  assert.equal(isDiscardedTypeText('unknown'), true);
  assert.equal(isDiscardedTypeText('Record<string, any>'), true);
  assert.equal(isDiscardedTypeText('import("/tmp/x")'), true);
  assert.equal(isDiscardedTypeText(''), true);
  assert.equal(isDiscardedTypeText(null), true);
  assert.equal(isDiscardedTypeText('Habit'), false);
  assert.equal(isDiscardedTypeText('HTMLElement'), false);

  const ladder = buildCandidateLadder(
    { kind: 'cast' },
    [{ text: 'any', source: 'contextual' }, { text: '{}', source: 'apparent' }, { text: 'Habit', source: 'parameter' }],
  );
  assert.ok(!ladder.some((c) => c.typeText === 'any' || c.typeText === '{}'));
  assert.ok(ladder.some((c) => c.rung === 'contextual' && c.typeText === 'Habit'));
  assert.ok(ladder.some((c) => c.rung === 'unknown' && c.typeText === 'unknown'));
  assert.ok(ladder.some((c) => c.rung === 'as-unknown-as' && c.typeText === 'Habit' && c.asUnknownAs));
  assert.ok(!ladder.some((c) => c.rung === 'as-unknown-as' && (c.typeText === 'any' || c.typeText === '{}')));

  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2020', strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler' },
      include: ['**/*.ts'],
    }),
    'loose.ts': 'export function id(x: any) { return x; }\nexport const n = id(1 as any);\n',
  });
  try {
    const result = runCheckerPass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'loose.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!/\bany\b/.test(after), after);
    assert.ok(!after.includes('{}'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: overlap reverts only the edit whose range hits the diagnostic.
assert.equal(rangesOverlap({ start: 10, end: 13 }, { start: 12, end: 20 }), true);
assert.equal(rangesOverlap({ start: 10, end: 13 }, { start: 13, end: 20 }), false);
assert.equal(rangesOverlap({ start: 10, end: 13 }, { start: 0, end: 10 }), false);
assert.equal(rangesOverlap(null, { start: 0, end: 1 }), false);
assert.equal(rangesOverlap({ start: NaN, end: 1 }, { start: 0, end: 1 }), false);

// Real program sees DOM lib types; a noLib program would not.
{
  const ts = loadTypeScript();
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2020', lib: ['dom'], strict: true, noEmit: true, types: [] },
      include: ['**/*.ts'],
    }),
    'dom.ts': 'export function tag(el: HTMLElement) { return el.tagName; }\nexport function go(n: HTMLElement) { return tag(n as any); }\n',
  });
  try {
    const bundle = createProjectPrograms(root, ts);
    const occ = remainingFocalList(root)[0];
    assert.ok(occ);
    const sf = bundle.programs[0].program.getSourceFile(resolve(root, 'dom.ts'));
    const found = [];
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    const inferred = inferOccurrence(ts, bundle.programs[0].checker, {
      node: found[0], kind: 'cast',
    }, sf);
    assert.ok(inferred.some((x) => x.text.includes('HTMLElement')), JSON.stringify(inferred));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Call-site union for parameter any; empty/invalid roots fail closed.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2020', strict: true, noEmit: true, module: 'esnext', moduleResolution: 'bundler' },
      include: ['**/*.ts'],
    }),
    'calls.ts': [
      'export function len(x: any) { return String(x).length; }',
      'export function use() { return len("abcd") + len("xy"); }',
      '',
    ].join('\n'),
  });
  try {
    runCheckerPass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'calls.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

assert.equal(createProjectPrograms('').programs.length, 0);
assert.equal(runCheckerPass({}).ok, false);
assert.equal(runCheckerPass({ root: null }).ok, false);
assert.deepEqual(remainingFocalList('/no/such/aegis-checker-root'), []);
assert.equal(createCheckerSession('').ok, false);
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2020', lib: ['dom'], strict: true, noEmit: true, types: [] },
      include: ['**/*.ts'],
    }),
    'once.ts': 'export function tag(el: HTMLElement) { return el.tagName; }\nexport function go(n: HTMLElement) { return tag(n as any); }\n',
  });
  try {
    const session = createCheckerSession(root);
    assert.equal(session.ok, true);
    assert.equal(session.builds, 1);
    runCheckerPass({ root, prove: tscProve, session });
    assert.equal(session.builds, 1); // programa/serviço criado uma vez, reusado
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('checker_pass: ok');
