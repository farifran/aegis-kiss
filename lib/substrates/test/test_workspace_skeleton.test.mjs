import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import {
  buildWorkspaceSkeleton,
  extractActiveTestCases,
  extractFileSymbols,
  extractJsTsComments,
  inspectTestFileAssertions,
  readTsconfigPathOptions,
  scanStructuralIntentMatches,
} from '../../lib/workspace_skeleton.mjs';
import { canonicalDigest } from '../../lib/canonical_json.mjs';

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

log('[CTDD TEST] Starting Workspace Skeleton AST Extractor Test Suite...');

// 1. Interfaces with Generics and Inheritance
{
  const tsCode = `
export interface BaseEntity {
  readonly id: string;
}

/** Represents a state model entity with generic options */
export interface Repository<T extends BaseEntity = BaseEntity> extends BaseEntity {
  find(id: string): Promise<T | null>;
  save(entity: T): Promise<void>;
}
`;
  const symbols = extractFileSymbols('src/repo.ts', tsCode);
  assert.equal(symbols.length, 2);

  const base = symbols.find((s) => s.name === 'BaseEntity');
  assert.ok(base);
  assert.equal(base.kind, 'INTERFACE');
  assert.equal(base.exported, true);
  assert.ok(base.signature.includes('readonly id: string'));

  const repo = symbols.find((s) => s.name === 'Repository');
  assert.ok(repo);
  assert.equal(repo.kind, 'INTERFACE');
  assert.equal(repo.exported, true);
  assert.ok(repo.signature.includes('<T extends BaseEntity = BaseEntity>'));
  assert.ok(repo.docComment?.includes('Represents a state model entity'));

  log('  PASS: Interfaces with generics, inheritance and JSDoc comments verified');
}

// 2. Type Aliases, Unions and Enums
{
  const tsCode = `
export type Status = 'ACTIVE' | 'PENDING' | 'REJECTED';
export type Mapped<T> = { [K in keyof T]: string };

export enum ErrorCode {
  INSUFFICIENT_FUNDS = 100,
  ACCOUNT_FROZEN = 101,
}
`;
  const symbols = extractFileSymbols('src/types.ts', tsCode);
  assert.equal(symbols.length, 3);

  const status = symbols.find((s) => s.name === 'Status');
  assert.equal(status?.kind, 'TYPE_ALIAS');
  assert.ok(status?.signature.includes("'ACTIVE' | 'PENDING' | 'REJECTED'"));

  const mapped = symbols.find((s) => s.name === 'Mapped');
  assert.equal(mapped?.kind, 'TYPE_ALIAS');
  assert.ok(mapped?.signature.includes('[K in keyof T]: string'));

  const errEnum = symbols.find((s) => s.name === 'ErrorCode');
  assert.equal(errEnum?.kind, 'ENUM');
  assert.ok(errEnum?.signature.includes('INSUFFICIENT_FUNDS = 100'));

  log('  PASS: Type aliases, union types and enums verified');
}

// 3. Functions, Overloads, Async and Body Stripping
{
  const tsCode = `
export async function processBatch<T>(items: readonly T[], limit: number): Promise<boolean> {
  // Heavy internal computation
  const filtered = items.slice(0, limit);
  if (filtered.length === 0) return false;
  return true;
}

function internalHelper(x: number): number {
  return x * 2;
}
`;
  const symbols = extractFileSymbols('src/engine.ts', tsCode);
  assert.equal(symbols.length, 2);

  const processBatch = symbols.find((s) => s.name === 'processBatch');
  assert.ok(processBatch);
  assert.equal(processBatch.kind, 'FUNCTION');
  assert.equal(processBatch.exported, true);
  // Must NOT leak function body ({ ... })
  assert.ok(!processBatch.signature.includes('Heavy internal computation'));
  assert.ok(processBatch.signature.startsWith('export async function processBatch<T>'));
  assert.ok(processBatch.signature.endsWith('Promise<boolean>'));

  const internal = symbols.find((s) => s.name === 'internalHelper');
  assert.ok(internal);
  assert.equal(internal.exported, false);
  assert.ok(!internal.signature.includes('return x * 2'));

  log('  PASS: Functions with generics, async and body-stripping verified');
}

// 4. Arrow Functions and Variable Declarations (const vs let)
{
  const tsCode = `
export const calculateFee = (amountCents: number, rate: number): number => {
  return Math.round(amountCents * rate);
};

export const MAX_RETRIES = 5;
export let currentStreak = 0;
`;
  const symbols = extractFileSymbols('src/calc.ts', tsCode);
  assert.equal(symbols.length, 3);

  const fn = symbols.find((s) => s.name === 'calculateFee');
  assert.ok(fn);
  assert.equal(fn.kind, 'FUNCTION');
  assert.equal(fn.exported, true);
  assert.ok(!fn.signature.includes('Math.round'));

  const max = symbols.find((s) => s.name === 'MAX_RETRIES');
  assert.ok(max);
  assert.equal(max.kind, 'CONST');
  assert.equal(max.exported, true);
  assert.ok(max.signature.includes('MAX_RETRIES = 5'));

  const streak = symbols.find((s) => s.name === 'currentStreak');
  assert.ok(streak);
  assert.equal(streak.kind, 'VARIABLE');
  assert.equal(streak.exported, true);

  // Huge const initializer must be compacted instead of dumping 4 KB into skeleton
  const bigTable = `export const HUGE_LOOKUP: readonly string[] = [${Array.from({ length: 80 }, (_, i) => `'ITEM_${i}'`).join(', ')}];\n`;
  const bigSyms = extractFileSymbols('src/big.ts', bigTable);
  assert.equal(bigSyms.length, 1);
  assert.ok(bigSyms[0].signature.length <= 240, `Expected compacted const signature <= 240 chars, got ${bigSyms[0].signature.length}`);
  assert.ok(bigSyms[0].signature.includes('HUGE_LOOKUP: readonly string[]'));
  assert.ok(bigSyms[0].signature.includes('chars */'));

  log('  PASS: Arrow functions, constants, variables and huge-const compaction verified');
}

// 5. Classes with Constructor, Properties and Public Methods
{
  const tsCode = `
export class SettlementLedger {
  readonly accountId: string;
  private secretKey: string;

  constructor(accountId: string) {
    this.accountId = accountId;
    this.secretKey = 'hidden';
  }

  public recordSettlement(amount: number): boolean {
    return true;
  }

  private internalValidate(): void {
    // hidden
  }
}
`;
  const symbols = extractFileSymbols('src/ledger.ts', tsCode);
  assert.equal(symbols.length, 1);

  const cls = symbols[0];
  assert.equal(cls.name, 'SettlementLedger');
  assert.equal(cls.kind, 'CLASS');
  assert.equal(cls.exported, true);
  // Must include public members, must NOT include private secretKey or private internalValidate
  assert.ok(cls.signature.includes('readonly accountId: string'));
  assert.ok(cls.signature.includes('constructor(accountId: string);'));
  assert.ok(cls.signature.includes('recordSettlement(amount: number): boolean;'));
  assert.ok(!cls.signature.includes('secretKey'));
  assert.ok(!cls.signature.includes('internalValidate'));

  log('  PASS: Class signatures with public member extraction verified');
}

// 6. Re-exports
{
  const tsCode = `
export { reverseSettlement as reverse, SettlementStatus } from './engine.js';
`;
  const symbols = extractFileSymbols('src/index.ts', tsCode);
  assert.equal(symbols.length, 2);

  const rev = symbols.find((s) => s.name === 'reverse');
  assert.ok(rev);
  assert.equal(rev.exported, true);
  assert.ok(rev.signature.includes("from './engine.js'"));

  log('  PASS: Re-exports verified');
}

// 7. Non-TypeScript Generic Extraction (Python & Shell)
{
  const pyCode = `
class AccountManager:
    def __init__(self, name):
        self.name = name

def execute_reversal(state, amount):
    return True

def _private_calc():
    pass
`;
  const pySymbols = extractFileSymbols('src/manager.py', pyCode);
  assert.equal(pySymbols.length, 3); // AccountManager (class), execute_reversal (public fn), _private_calc (private fn)
  assert.equal(pySymbols[0].name, 'AccountManager');
  assert.equal(pySymbols[0].kind, 'CLASS');
  assert.equal(pySymbols[1].name, 'execute_reversal');
  assert.equal(pySymbols[1].kind, 'FUNCTION');
  assert.equal(pySymbols[1].exported, true);
  assert.equal(pySymbols[2].name, '_private_calc');
  assert.equal(pySymbols[2].kind, 'FUNCTION');
  assert.equal(pySymbols[2].exported, false);

  const shCode = `
function deploy_ledger() {
  echo "deploying"
}
`;
  // Shell fora do foco TS+Python: degrada sem símbolos (sem parser artesanal)
  const shSymbols = extractFileSymbols('src/deploy.sh', shCode);
  assert.deepEqual(shSymbols, []);

  log('  PASS: Python extraction + Shell degraded verified');
}

// 8. Full Workspace Skeleton Construction, Deterministic Sorting & Schema Validation
{
  const records = [
    {
      path: 'src/b_ledger.ts',
      text: 'export function withdraw(amount: number): void {}',
    },
    {
      path: 'src/a_types.ts',
      text: 'export interface Account { id: string; }',
    },
  ];

  const skeleton = buildWorkspaceSkeleton(records);
  assert.equal(skeleton.schema, 'aegis.workspace_skeleton.v1');
  assert.equal(skeleton.symbolCount, 2);
  assert.equal(skeleton.symbols[0].path, 'src/a_types.ts');
  assert.equal(skeleton.symbols[1].path, 'src/b_ledger.ts');
  assert.deepEqual(skeleton.degraded, []);
  assert.equal(skeleton.digest, canonicalDigest({
    schema: 'aegis.workspace_skeleton.v1',
    symbolCount: 2,
    symbols: skeleton.symbols,
    degraded: skeleton.degraded,
    adapterImports: skeleton.adapterImports,
    cacheKey: skeleton.cacheKey,
  }));

  log('  PASS: Full Workspace Skeleton construction and deterministic sort verified');
}

// 9. Official TS Comment Extraction (ignores multiline templates & regex literals; catches real comments)
{
  const trickyTs = [
    'const tpl = `',
    '  // eslint-disable-next-line',
    '  /* @ts-ignore */',
    '`;',
    'const re1 = /foo\\/\\/ @ts-ignore/;',
    'const re2 = /\\/\\* eslint-disable \\*\\//;',
    'export function f(x: number): number {',
    '  const s = `${/* @ts-ignore */ x}`;',
    '  if (!s) { /* eslint-disable */ }',
    '  return x; // trailing-check',
    '}',
    '// eof-comment',
  ].join('\n');

  const comments = extractJsTsComments('src/tricky.ts', trickyTs);
  assert.equal(comments.length, 4, `Expected exactly 4 real comments, got: ${JSON.stringify(comments)}`);
  assert.equal(comments[0].kind, 'block');
  assert.equal(comments[0].startLine, 8);
  assert.ok(comments[0].text.includes('@ts-ignore'));
  assert.equal(comments[1].kind, 'block');
  assert.equal(comments[1].startLine, 9);
  assert.ok(comments[1].text.includes('eslint-disable'));
  assert.equal(comments[2].kind, 'line');
  assert.equal(comments[2].startLine, 10);
  assert.ok(comments[2].text.includes('trailing-check'));
  assert.equal(comments[3].kind, 'line');
  assert.equal(comments[3].startLine, 12);
  assert.ok(comments[3].text.includes('eof-comment'));

  // Non-JS/TS extension returns empty array
  assert.deepEqual(extractJsTsComments('src/style.css', '/* eslint-disable */'), []);

  log('  PASS: Official TS comment extraction verified against multiline templates & regex literals');
}

// 10. Same-Reference Pure Tautologies vs. Legitimate Determinism & Negated Assertions
{
  const tautologyTest = [
    "test('same identifier expect', () => { expect(result).toBe(result); });",
    "test('same property chain expect', () => { expect(res.ok).toStrictEqual(res.ok); });",
    "test('same identifier assert', () => { assert.strictEqual(val, val); });",
    "test('same property chain assert', () => { assert.deepStrictEqual(state.items, state.items); });",
  ].join('\n');
  const bad = inspectTestFileAssertions('src/bad.test.ts', tautologyTest);
  assert.equal(bad.assertionViolations.length, 4, `Expected 4 same-ref tautologies, got: ${bad.assertionViolations.join('; ')}`);

  const legitimateTest = [
    "test('determinism call', () => { expect(compute(x)).toBe(compute(x)); });",
    "test('negated expect', () => { expect(x).not.toBe(x); });",
    "test('resolves expect', async () => { await expect(promise).resolves.toBe(promise); });",
    "test('negated assert', () => { assert.notStrictEqual(x, x); });",
    "test('distinct refs', () => { expect(actual).toEqual(expected); });",
    "test('not toThrow smoke', () => { expect(() => init({})).not.toThrow(); });",
  ].join('\n');
  const good = inspectTestFileAssertions('src/good.test.ts', legitimateTest);
  assert.deepEqual(good.assertionViolations, [], `Expected 0 violations for legitimate tests, got: ${good.assertionViolations.join('; ')}`);

  log('  PASS: Same-reference pure tautologies vs legitimate determinism/negated assertions verified');
}

test('AC-2: workspace_skeleton trata skip/todo em opções, evita EISDIR no tsconfig e guarda loadTypeScript', () => {
  const skippedCasesSrc = [
    "test('AC-skip', { skip: true }, () => { assert.ok(val); });",
    "test('AC-todo', { todo: true }, () => { assert.ok(val); });",
    "test('AC-active', { skip: false }, () => { assert.ok(val); });",
    "describe('suite-skip', { skip: true }, () => { test('AC-nested-skip', () => { assert.ok(val); }); });",
  ].join('\n');
  const active = extractActiveTestCases('src/sample.test.mjs', skippedCasesSrc);
  assert.deepEqual(active.titles, ['AC-active']);
  assert.equal(active.caseCount, 1);

  const inspected = inspectTestFileAssertions('src/sample.test.mjs', skippedCasesSrc, { includeCounts: true });
  assert.equal(inspected.testCaseCount, 1);
  assert.equal(inspected.onlyViolations.length, 0);

  const onlyWithSkip = inspectTestFileAssertions(
    'src/only-skip.test.mjs',
    "test('AC-only-skip', { only: true, skip: true }, () => { assert.ok(val); });",
    { includeCounts: true },
  );
  assert.equal(onlyWithSkip.onlyViolations.length, 1);
  assert.equal(onlyWithSkip.testCaseCount, 0);

  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-tsconfig-dir-ac2-'));
  try {
    mkdirSync(resolve(dir, 'base'), { recursive: true });
    writeFileSync(resolve(dir, 'base.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@base/*': ['src/base/*'] } },
    }));
    writeFileSync(resolve(dir, 'tsconfig.json'), JSON.stringify({
      extends: './base',
      compilerOptions: { paths: { '@app/*': ['src/app/*'] } },
    }));
    assert.deepEqual(readTsconfigPathOptions(dir), {
      baseUrl: '.',
      paths: { '@base/*': ['src/base/*'], '@app/*': ['src/app/*'] },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const skeletonSrc = readFileSync(resolve(import.meta.dirname, '../../lib/workspace_skeleton.mjs'), 'utf8');
  assert.match(skeletonSrc, /if \(activeSpecs\.length === 0 \|\| !tsAstEnabled\(\{ astLanguages \}\) \|\| !loadTypeScript\(\)\) return \[\];/u);
  assert.match(skeletonSrc, /if \(!tsconfigDir \|\| !tsAstEnabled\(options\) \|\| !loadTypeScript\(\)\) return null;/u);
  assert.deepEqual(scanStructuralIntentMatches({ intent: '', observedTextPaths: [], sourceBytesByPath: new Map() }), []);
  const hits = scanStructuralIntentMatches({
    intent: 'remover catch vazio',
    observedTextPaths: ['src/app.mjs'],
    sourceBytesByPath: new Map([['src/app.mjs', new TextEncoder().encode('try { run(); } catch {}\n')]]),
  });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].production[0].lines, [1]);
});

log('[CTDD TEST] All Workspace Skeleton AST Extractor tests passed successfully!');
