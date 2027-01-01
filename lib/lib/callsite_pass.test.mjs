import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createCheckerSession,
  inferFromCallSitesAndUsage,
  isDiscardedTypeText,
  projectEndToEndMs,
  rangesOverlap,
  remainingFocalList,
  runDeterministicLintPasses,
  usageAcceptsUnknown,
  END_TO_END_BUDGET_MS,
} from './callsite_pass.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-callsite-pass-'));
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
  return {
    warnings: 0,
    errors: bin.status === 0 ? 0 : 1,
    typecheckOk: bin.status === 0,
    diagnostics: [],
    lintTotal: 0,
  };
}

assert.equal(rangesOverlap({ start: 0, end: 4 }, { start: 3, end: 8 }), true);
assert.equal(rangesOverlap({ start: 0, end: 4 }, { start: 4, end: 8 }), false);
assert.equal(rangesOverlap(null, { start: 0, end: 1 }), false);
assert.equal(isDiscardedTypeText('any'), true);
assert.equal(isDiscardedTypeText('unknown'), true);
assert.equal(isDiscardedTypeText('{}'), true);
assert.equal(isDiscardedTypeText('string'), false);
assert.equal(isDiscardedTypeText(''), true);
assert.equal(isDiscardedTypeText(null), true);
assert.equal(projectEndToEndMs(1000, 0), 1000);
assert.equal(projectEndToEndMs(1000, 2), 1000 + 24_000);
assert.equal(projectEndToEndMs(NaN, -1), 0);
assert.equal(END_TO_END_BUDGET_MS, 840_000);

assert.equal(createCheckerSession('').ok, false);
assert.equal(runDeterministicLintPasses({}).ok, false);
assert.deepEqual(remainingFocalList('/no/such/aegis-callsite-root'), []);

// AC-1 call sites: parâmetro `any` recebe a união dos argumentos reais.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'calls.ts': [
      'export function len(x: any) { return String(x).length; }',
      'export function use() { return len("abcd") + len("xy"); }',
      '',
    ].join('\n'),
  });
  try {
    const session = createCheckerSession(root);
    assert.equal(session.ok, true);
    const item = session.sourceFiles()[0];
    const occs = [];
    const visit = (n) => {
      if (n.kind === session.ts.SyntaxKind.AnyKeyword) occs.push(n);
      session.ts.forEachChild(n, visit);
    };
    visit(item.sf);
    assert.equal(occs.length, 1);
    const occ = {
      node: occs[0], kind: 'param',
    };
    const inferred = inferFromCallSitesAndUsage(session.ts, item.checker, occ, item.sf, session.allSourceFiles());
    assert.ok(inferred.some((x) => x.source === 'call-sites' && (x.text === 'string' || x.text.includes('string'))), JSON.stringify(inferred));
    runDeterministicLintPasses({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'calls.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-2 uso: leitura de propriedade sintetiza helper estrutural.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'usage.ts': [
      'export function idOf(row: any) { return row.id; }',
      'export function demo() { return idOf({ id: "a1" }); }',
      '',
    ].join('\n'),
  });
  try {
    runDeterministicLintPasses({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'usage.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-3 retorno: tipo sai das expressões de return, não de `any`.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'ret.ts': [
      'export function n(): any { return 7; }',
      'export function use() { return n() + 1; }',
      '',
    ].join('\n'),
  });
  try {
    runDeterministicLintPasses({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'ret.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.ok(after.includes('number') || after.includes('7'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-4 cast desnecessário: `as any` some quando o tipo aparente já serve.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'cast.ts': 'export function tag(el: HTMLElement) { return el.tagName; }\nexport function go(n: HTMLElement) { return tag(n as any); }\n',
  });
  try {
    const session = createCheckerSession(root);
    assert.equal(session.builds, 1);
    runDeterministicLintPasses({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'cast.ts'), 'utf8');
    assert.ok(!after.includes('as any'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: empty / missing root never throws; discarded types stay discarded.
assert.equal(isDiscardedTypeText('Foo & any'), true);
assert.equal(createCheckerSession(null).ok, false);

// AC-5 unknown com estreitamento: payload só usa == null, typeof e JSON.stringify.
{
  assert.equal(usageAcceptsUnknown(null, null, ''), false);
  const ts = loadTypeScript();
  const sf = ts.createSourceFile('p.ts', [
    'export function bytes(payload: any): number {',
    '  if (payload == null) return 0;',
    '  if (typeof payload === "string") return payload.length;',
    '  return JSON.stringify(payload).length;',
    '}',
    '',
  ].join('\n'), ts.ScriptTarget.Latest, true);
  assert.equal(usageAcceptsUnknown(ts, sf, 'payload'), true);
  const unsafe = ts.createSourceFile('u.ts', 'export function id(x: any) { return x(); }\n', ts.ScriptTarget.Latest, true);
  assert.equal(usageAcceptsUnknown(ts, unsafe, 'x'), false);

  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
    'payload.ts': [
      'export function bytes(payload: any): number {',
      '  if (payload == null) return 0;',
      '  if (typeof payload === "string") return payload.length;',
      '  return JSON.stringify(payload).length;',
      '}',
      'export function use() { return bytes({ a: 1 }) + bytes("x"); }',
      '',
    ].join('\n'),
  });
  try {
    runDeterministicLintPasses({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'payload.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('callsite_pass: ok');

