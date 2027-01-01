import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  isMutableViewSite,
  isTestLintFile,
  runTestFilePass,
  remainingFocalList,
  createCheckerSession,
} from './checker_pass.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-test-file-pass-'));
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

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
    module: 'esnext', moduleResolution: 'bundler', types: [],
  },
  include: ['**/*.ts'],
});

// AC-1 visão mutável: arquivo de teste escreve campo readonly via `as any`;
// o passe troca por visão mutável do tipo real e o typecheck continua verde.
{
  assert.equal(isTestLintFile('services/dataMerge.test.ts'), true);
  assert.equal(isTestLintFile('tests/swNavigation.test.ts'), true);
  assert.equal(isTestLintFile('vitest.setup.ts'), true);
  assert.equal(isTestLintFile('tests/test-utils.ts'), true);
  assert.equal(isTestLintFile('services/cloud.ts'), false);
  assert.equal(isTestLintFile(''), false);
  assert.equal(isTestLintFile(null), false);

  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'state.ts': 'export interface AppState { readonly habits: readonly string[]; lastModified: number }\nexport const state: AppState = { habits: [], lastModified: 0 };\n',
    'merge.test.ts': [
      'import type { AppState } from "./state";',
      'export function seed(local: AppState): void {',
      '  (local as any).habits = ["h1"];',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const before = readFileSync(resolve(root, 'merge.test.ts'), 'utf8');
    assert.ok(before.includes('as any'));
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'merge.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.equal(result.kept >= 1, true, JSON.stringify(result));
    assert.ok(!after.includes('as any'), after);
    assert.ok(after.includes('as unknown as'), after);
    assert.ok(after.includes('-readonly'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
    assert.equal(remainingFocalList(root).filter((o) => o.file === 'merge.test.ts').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-2 fronteira: o mesmo `as any` em arquivo de produção não é alvo deste passe.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'state.ts': 'export interface AppState { readonly habits: readonly string[] }\n',
    'cloud.ts': [
      'import type { AppState } from "./state";',
      'export function seed(local: AppState): void {',
      '  (local as any).habits = ["h1"];',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'cloud.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.equal(result.kept, 0);
    assert.ok(after.includes('as any'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: anotação `: any` e cast que não é acesso a membro ficam para outra ideia.
{
  const ts = loadTypeScript();
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'annot.test.ts': 'export function id(x: any) { return x; }\nexport const n = 1 as any;\n',
  });
  try {
    const session = createCheckerSession(root);
    const sf = session.services[0].service.getProgram().getSourceFile(resolve(root, 'annot.test.ts'));
    const found = [];
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.equal(found.length, 2);
    assert.equal(isMutableViewSite(ts, { node: found[0] }), false);
    assert.equal(isMutableViewSite(ts, { node: found[1] }), false);
    const result = runTestFilePass({ root, prove: tscProve, session });
    const after = readFileSync(resolve(root, 'annot.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes(': any'), after);
    assert.ok(after.includes('unknown'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: acesso indexado `(state as any)[k]` também é visão mutável.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'idx.test.ts': [
      'interface Box { readonly n: number }',
      'export function set(box: Box, k: "n"): void {',
      '  (box as any)[k] = 2;',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'idx.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes('as any'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-3 construtor de fixture: `makeX(): any` em teste ganha o tipo do contexto
// de chamada; `as any` redundante no resultado cai quando já é atribuível.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'habit.ts': 'export interface Habit { id: string; name: string }\n',
    'fixture.test.ts': [
      'import type { Habit } from "./habit";',
      'const makeHabit = (id: string): any => ({ id, name: "n" });',
      'export function seed(): Habit[] {',
      '  return [makeHabit("h1") as any];',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'fixture.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes(': any'), after);
    assert.ok(!after.includes('as any'), after);
    assert.ok(after.includes('Habit'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: função de produção com retorno any não é construtor desta faixa.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'prod.ts': 'export const makeHabit = (id: string): any => ({ id });\nexport const h = makeHabit("x") as any;\n',
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'prod.ts'), 'utf8');
    assert.equal(result.kept, 0);
    assert.ok(after.includes(': any'), after);
    assert.ok(after.includes('as any'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-4 vínculo de módulo: `let t: any` atribuído depois com `mod.t` ganha o
// tipo real da função exportada.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'i18n.ts': 'export function t(key: string): string { return key; }\n',
    'i18n.test.ts': [
      'let t: any;',
      'export async function load(): Promise<void> {',
      '  const mod = await import("./i18n");',
      '  t = mod.t;',
      '  t("ok");',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'i18n.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: `let x: any` sem atribuição de módulo permanece.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'loose.test.ts': 'let loose: any;\nexport const n = 1;\n',
  });
  try {
    runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'loose.test.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.ok(after.includes('unknown'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-5 fake Request/Event: parâmetro `any` cujos campos são lidos vira objeto
// estrutural com `unknown`, sem `any` explícito.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'sw.test.ts': [
      'export function handle(event: any): string {',
      '  event.respondWith(Promise.resolve("ok"));',
      '  return String(event.request);',
      '}',
      'export function open(): { result?: unknown } {',
      '  const req: any = {};',
      '  req.result = { ok: true };',
      '  req.onsuccess?.();',
      '  return req;',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'sw.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes(': any'), after);
    assert.ok(after.includes('unknown'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Boundary: `any` sem uso de propriedade não vira fake estrutural.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'plain.test.ts': 'export function id(x: any) { return x; }\n',
  });
  try {
    runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'plain.test.ts'), 'utf8');
    assert.ok(!after.includes(': any'), after);
    assert.ok(after.includes('unknown'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-8 any aninhado: Promise<any> / Map<string, any> em teste viram unknown.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'nested.test.ts': [
      'export async function load(): Promise<any> { return 1; }',
      'export const bag: Map<string, any> = new Map();',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'nested.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!/\bany\b/.test(after), after);
    assert.ok(after.includes('unknown'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-9 Partial/união: literal incompleto vira Partial<T>; null vira T | null;
// (window as any).campo cai quando Window já declara o campo.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'globals.d.ts': 'interface Window { OneSignal?: { id: string } }\n',
    'cast.test.ts': [
      'export function clear(): void { delete (window as any).OneSignal; }',
      'export function parse(iso: string | null): string { return iso || ""; }',
      'export function bad(): string { return parse(null as any); }',
      'export function take(x: Partial<{ id: string; name: string }>): string { return x.id || ""; }',
      'export function partial(): string { return take({ id: "h1" } as any); }',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'cast.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes('as any'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-10 alias typeof import: `let t: any` atribuído de `mod.t` vira
// `AegisTestModule['t']`, sem imprimir a assinatura longa.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'i18n.ts': 'export function t(key: string): string { return key; }\nexport async function setLanguage(lang: "pt" | "en"): Promise<void> { void lang; }\n',
    'i18n.test.ts': [
      'let t: any;',
      'let setLanguage: any;',
      'export async function load(): Promise<void> {',
      '  const mod = await import("./i18n");',
      '  t = mod.t;',
      '  setLanguage = mod.setLanguage;',
      '  await setLanguage("pt");',
      '  t("ok");',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'i18n.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(!after.includes(': any'), after);
    assert.ok(
      after.includes("typeof import('./i18n')") || after.includes('typeof import("./i18n")')
        || after.includes('(key: string) => string'),
      after,
    );
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-1 combo D+f533087: parâmetro `any` de callback com tipo contextual some
// quando o typecheck continua verde; o `any` explícito deixa de existir.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'setup.test.ts': [
      'export function run(cb: (input: string, init?: number) => string): string {',
      '  return cb("ok", 1);',
      '}',
      'export const out = run((input: any, init?: any) => input + String(init ?? 0));',
      '',
    ].join('\n'),
  });
  try {
    const before = readFileSync(resolve(root, 'setup.test.ts'), 'utf8');
    assert.ok(before.includes('input: any'));
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'setup.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.equal(result.kept >= 1, true, JSON.stringify(result));
    assert.ok(!after.includes(': any'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// AC-2 manter só abaixo de 96: cast `as any` cujo contexto já tem união
// literal vira essa união; se o tipo contextual não fecha, o isolamento
// devolve o `any` e o arquivo permanece compilável.
{
  const root = writeFixture({
    'tsconfig.json': TSCONFIG,
    'habit.ts': 'export type TimeOfDay = "Morning" | "Afternoon" | "Evening";\nexport function setStatus(time: TimeOfDay): TimeOfDay { return time; }\n',
    'habit.test.ts': [
      'import { setStatus } from "./habit";',
      'setStatus(["Morning", "Afternoon", "Evening"][0] as any);',
      'const broken = (null as any).missing;',
      'void broken;',
      '',
    ].join('\n'),
  });
  try {
    const result = runTestFilePass({ root, prove: tscProve });
    const after = readFileSync(resolve(root, 'habit.test.ts'), 'utf8');
    assert.equal(result.ok, true);
    assert.ok(after.includes('as "Morning" | "Afternoon" | "Evening"') || !after.includes('as any'), after);
    assert.equal(tscProve(root).typecheckOk, true, JSON.stringify(tscProve(root).diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

assert.equal(runTestFilePass({}).ok, false);
assert.equal(runTestFilePass({ root: null }).ok, false);
assert.equal(isMutableViewSite(null, null), false);

console.log('test_file_pass: ok');
