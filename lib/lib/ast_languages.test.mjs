import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { analyzeFilesWithAstAdapters, detectAstLanguages, normalizeAstLanguages, probeAstAdapters } from './ast_adapters.mjs';
import { runHarnessDoctor } from './doctor.mjs';
import { analyzeProjectForInit } from './project_onboarding.mjs';
import { buildWorkspaceSkeleton } from './workspace_skeleton.mjs';

function repo(files) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-ast-lang-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(resolve(root, rel, '..'), { recursive: true });
    writeFileSync(resolve(root, rel), text);
  }
  return root;
}

test('astLanguages: aliases normalizam, inválido falha fechado, detecção por extensão', () => {
  assert.deepEqual(normalizeAstLanguages(['JS', 'py', 'typescript']), ['python', 'typescript']);
  assert.equal(normalizeAstLanguages(null), null);
  assert.throws(() => normalizeAstLanguages(['rust']), /astLanguages:rust/u);
  assert.deepEqual(detectAstLanguages(['a.ts', 'b.js', 'c.py', 'd.md']), ['python', 'typescript']);
});

test('só TypeScript: Python não executa subprocesso nem sonda', () => {
  const analysis = analyzeFilesWithAstAdapters(
    [{ path: 'app/main.py', text: 'def main():\n    return 1\n' }],
    { astLanguages: ['typescript'], pythonBin: 'aegis-nonexistent-python' },
  );
  assert.equal(analysis.byPath.size, 0);
  assert.equal(analysis.degradedPaths.get('app/main.py'), 'ast_language_not_selected');
  assert.equal(probeAstAdapters({ astLanguages: ['typescript'], pythonBin: 'aegis-nonexistent-python' }).python, null);
});

test('skeleton respeita seleção nos dois sentidos', () => {
  const tsOnly = buildWorkspaceSkeleton(
    [{ path: 'src/a.ts', text: 'export const a = 1;\n' }, { path: 'src/b.py', text: 'def b():\n    return 1\n' }],
    { astLanguages: ['typescript'] },
  );
  assert.ok(tsOnly.symbols.some((s) => s.name === 'a'));
  assert.deepEqual(tsOnly.degraded, [{ path: 'src/b.py', reason: 'ast_language_not_selected' }]);
  const pyOnly = buildWorkspaceSkeleton(
    [{ path: 'src/a.ts', text: 'export const a = 1;\n' }],
    { astLanguages: ['python'] },
  );
  assert.equal(pyOnly.symbols.length, 0);
  assert.deepEqual(pyOnly.degraded, [{ path: 'src/a.ts', reason: 'ast_language_not_selected' }]);
});

test('init detecta só TypeScript no projeto TS/JS e só Python no projeto Python', () => {
  const tsRoot = repo({ 'package.json': '{"name":"askesis-like"}\n', 'src/app.ts': 'export const x = 1;\n', 'src/util.js': 'export const y = 2;\n' });
  assert.deepEqual(analyzeProjectForInit(tsRoot).projectConfig.astLanguages, ['typescript']);
  const pyRoot = repo({ 'pyproject.toml': '[project]\nname="py"\n', 'src/app.py': 'def main():\n    return 1\n' });
  assert.deepEqual(analyzeProjectForInit(pyRoot).projectConfig.astLanguages, ['python']);
});

test('doctor: seleção TS passa sem Python; código Python fora da seleção avisa', () => {
  const root = repo({
    'package.json': '{"name":"x"}\n',
    'src/app.ts': 'export const x = 1;\n',
    '.harness/config/project.json': JSON.stringify({ sourceRoots: ['src'], astLanguages: ['typescript'] }),
  });
  const ok = runHarnessDoctor(root).checks.find((c) => c.id === 'ast_languages');
  assert.equal(ok?.code, 'DOCTOR_AST_LANGUAGES_OK');
  writeFileSync(resolve(root, 'src/tool.py'), 'def tool():\n    return 1\n');
  const warn = runHarnessDoctor(root).checks.find((c) => c.id === 'ast_languages');
  assert.equal(warn?.code, 'DOCTOR_AST_LANGUAGE_NOT_SELECTED');
});

test('recursos além AST respeitam seleção e dependências JS/TS são opcionais', async () => {
  const { runPythonRulesStage } = await import('./python_checks.mjs');
  const { inspectFileForDiffGuard } = await import('./diff_guard.mjs');
  const { loadProjectConfig } = await import('./workspace_observer.mjs');
  const dir = mkdtempSync(resolve(tmpdir(), 'aegis-lang-res-'));
  try {
    mkdirSync(resolve(dir, 'src'), { recursive: true });
    writeFileSync(resolve(dir, 'src/a.py'), 'def f():\n    try:\n        pass\n    except:\n        pass\n');
    writeFileSync(resolve(dir, 'src/a.ts'), '// eslint-disable\nexport const a = 1;\n');
    const results = [];
    runPythonRulesStage({ repositoryRoot: dir, changedProductFiles: ['src/a.py'], results,
      pushStageResult: (r, s) => r.push(s), astLanguages: ['typescript'] });
    assert.equal(results.length, 0);
    const violations = [];
    inspectFileForDiffGuard(dir, 'src/a.ts', violations, { addedLineSet: null, astLanguages: ['python'] });
    assert.ok(violations.some((v) => v.includes('eslint-disable')));
    mkdirSync(resolve(dir, '.harness/config'), { recursive: true });
    writeFileSync(resolve(dir, '.harness/config/project.json'), JSON.stringify({ astLanguages: ['rust'] }));
    const cfg = loadProjectConfig(dir);
    assert.deepEqual(cfg.astLanguages, []);
    assert.match(cfg.astLanguagesError ?? '', /invalid_project_config:astLanguages/);
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    for (const name of ['typescript', 'eslint', 'tsx', 'typescript-eslint', '@eslint/js']) {
      assert.ok(pkg.optionalDependencies[name], name);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
