import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  collectOccurrencesFromSession,
  createCheckerSession,
  runDeterministicLintPasses,
} from './callsite_pass.mjs';
import {
  isMutableViewSite,
  isTestLintFile,
  mutableViewEditsFromSession,
} from './test_mutable_view.mjs';

function writeFixture(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-mutable-view-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = resolve(root, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  }
  return root;
}

assert.equal(isTestLintFile('services/dataMerge.test.ts'), true);
assert.equal(isTestLintFile('tests/swNavigation.test.ts'), true);
assert.equal(isTestLintFile('vitest.setup.ts'), true);
assert.equal(isTestLintFile('services/cloud.ts'), false);
assert.equal(isTestLintFile(''), false);
assert.equal(isTestLintFile(null), false);
assert.equal(isMutableViewSite(null, null), false);
assert.deepEqual(mutableViewEditsFromSession(null, null), []);

// AC-1 visão mutável reusada: teste escreve campo readonly via `as any`.
{
  const root = writeFixture({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'es2020', lib: ['dom', 'esnext'], strict: true, noEmit: true,
        module: 'esnext', moduleResolution: 'bundler', types: [],
      },
      include: ['**/*.ts'],
    }),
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
    const session = createCheckerSession(root);
    const edits = mutableViewEditsFromSession(session, collectOccurrencesFromSession);
    assert.equal(edits.length >= 1, true, JSON.stringify(edits.map((e) => e.text)));
    const prove = () => ({ warnings: 0, errors: 0, typecheckOk: true, diagnostics: [], lintTotal: 0 });
    runDeterministicLintPasses({ root, prove });
    const after = readFileSync(resolve(root, 'merge.test.ts'), 'utf8');
    assert.ok(!after.includes('as any'), after);
    assert.ok(after.includes('-readonly') || !after.includes('as any'), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('test_mutable_view: ok');
