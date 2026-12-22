import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { initGitRepo, writeFileDeep } from './_helpers.mjs';

/** Repo calc.mjs mínimo (config, ARCHITECTURE, testes AC-1/AC-2, commit base). */
export function createCalcRepo(prefix, { baseRef = false } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  writeFileDeep(dir, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    lintCommand: null,
    typecheckCommand: null,
  }, null, 2));
  writeFileDeep(dir, 'ARCHITECTURE.md', '# Arch\n- `R1` [hard]: regra base.\n');
  writeFileDeep(dir, '.gitignore', 'node_modules\n.harness/runtime/\n');
  writeFileDeep(dir, 'src/calc.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileDeep(dir, 'src/calc.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { add } from './calc.mjs';",
    "test('AC-1: soma positivos', () => { assert.equal(add(2, 3), 5); });",
    "test('AC-2: soma com zero', () => { assert.equal(add(4, 0), 4); });",
  ].join('\n') + '\n');
  initGitRepo(dir, { message: 'base commit' });
  if (baseRef) execFileSync('git', ['branch', 'base-ref'], { cwd: dir, encoding: 'utf8' });
  return dir;
}
