import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import test from 'node:test';

const rootDir = resolve(import.meta.dirname, '../../..');

test('AC-1 regras universais da legacy bloqueiam async forEach, NaN, mixed-then, async executor, bracket-private e useless-catch', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-legacy-lint-'));
  try {
    cpSync(resolve(rootDir, 'eslint.config.js'), resolve(dir, 'eslint.config.js'));
    symlinkSync(resolve(rootDir, 'node_modules'), resolve(dir, 'node_modules'), 'dir');
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'legacy-lint', type: 'module' }));
    writeFileSync(resolve(dir, 'src/bad.mjs'), [
      'export async function bad(xs, p, o, v) {',
      '  xs.forEach(async (x) => { await x; });',
      '  if (v === NaN) return 1;',
      '  p.then(() => 1, () => 2);',
      '  const q = new Promise(async () => {});',
      "  const hidden = o['#secret'];",
      '  try { await q; } catch (e) { throw e; }',
      '  return hidden;',
      '}',
      '',
    ].join('\n'));
    const res = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.notEqual(res.status, 0, `eslint deveria falhar: ${res.stdout}${res.stderr}`);
    for (const marker of ['Async callback in forEach', 'use-isnan', 'Mixed then', 'no-async-promise-executor', 'Bracket access', 'no-useless-catch']) {
      assert.ok(res.stdout.includes(marker), `esperado ${marker} em: ${res.stdout}`);
    }
    writeFileSync(resolve(dir, 'src/bad.mjs'), 'export function ok(v) { return Number.isNaN(v) ? 0 : v; }\n');
    const clean = spawnSync(resolve(rootDir, 'node_modules/.bin/eslint'), ['src'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, AEGIS_SRC_DIRS: 'src' },
    });
    assert.equal(clean.status, 0, `eslint limpo deveria passar: ${clean.stdout}${clean.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
