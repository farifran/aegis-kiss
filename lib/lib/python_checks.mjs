import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { analyzeFilesWithAstAdapters } from './ast_adapters.mjs';
import { aegisCommand } from './command_name.mjs';
import { normalizeRepoRelativePath } from './workspace_observer.mjs';

function readProjectTextSafe(projectDir, name) {
  try {
    return readFileSync(resolve(projectDir, name), 'utf8');
  } catch {
    return '';
  }
}

function detectPythonTypechecker(projectDir) {
  const pyproject = readProjectTextSafe(projectDir, 'pyproject.toml');
  if (existsSync(resolve(projectDir, 'pyrightconfig.json')) || /^\[tool\.pyright\b/mu.test(pyproject)) {
    return { tool: 'pyright', args: [] };
  }
  if (existsSync(resolve(projectDir, 'mypy.ini')) || existsSync(resolve(projectDir, '.mypy.ini'))
    || /^\[tool\.mypy\b/mu.test(pyproject) || /^\[mypy\]/mu.test(readProjectTextSafe(projectDir, 'setup.cfg'))) {
    return { tool: 'mypy', args: ['.'] };
  }
  return null;
}

function resolvePythonToolBin(projectDir, repositoryRoot, tool) {
  const candidates = [
    resolve(projectDir, '.venv/bin', tool),
    resolve(projectDir, 'venv/bin', tool),
    resolve(repositoryRoot, '.venv/bin', tool),
    resolve(projectDir, 'node_modules/.bin', tool),
  ];
  return candidates.find(existsSync) ?? tool;
}

/**
 * Typecheck Python por default (paridade com tsc): config do projeto
 * (pyright/mypy) manda; sem config, aviso explicito, nunca silencio.
 */
export function runPythonTypecheckStage({ repositoryRoot, projectDir, pyFiles, results, warnings, nodeRuntime, runStep, pushStageResult, compactErrorLines }) {
  if (!pyFiles || pyFiles.length === 0) return;
  const detected = detectPythonTypechecker(projectDir);
  if (!detected) {
    warnings.push('typecheck não configurado: Python sem pyrightconfig.json/[tool.pyright] nem mypy.ini/[tool.mypy]; declare typecheckCommand em .harness/config/project.json ou null para desabilitar explicitamente.');
    return;
  }
  const bin = resolvePythonToolBin(projectDir, repositoryRoot, detected.tool);
  const res = runStep(bin, detected.args, projectDir, { nodeRuntime });
  pushStageResult(results, {
    name: 'python_typecheck',
    ok: res.ok,
    failCode: 'PYTHON_TYPECHECK_FAILED',
    summary: res.ok ? `0 erros de tipo (${detected.tool})` : `erros de tipo (${detected.tool})`,
    fixHint: res.ok ? null : `Corrija os erros de tipo reportados pelo ${detected.tool} (instale-o no .venv do projeto se ausente) e revalide com ${aegisCommand} check.`,
    details: res.ok ? [] : compactErrorLines(res.output),
  });
}

export function runPythonRulesStage({ repositoryRoot, changedProductFiles, results, pushStageResult }) {
  const pyFiles = [...changedProductFiles]
    .filter((f) => /\.(?:py|pyi)$/u.test(f) && existsSync(f));
  if (pyFiles.length === 0) return;
  const records = pyFiles.map((f) => ({
    path: normalizeRepoRelativePath(relative(repositoryRoot, f)) ?? relative(repositoryRoot, f),
    text: readFileSync(f, 'utf8'),
  }));
  const analysis = analyzeFilesWithAstAdapters(records);
  const violations = records.flatMap((r) => analysis.byPath.get(r.path)?.ruleViolations ?? []);
  pushStageResult(results, {
    name: 'python_rules',
    ok: violations.length === 0,
    failCode: 'PYTHON_RULES_FAILED',
    summary: violations.length === 0 ? 'limpo (except/retorno tipado)' : `${violations.length} violacao(oes) de regra Python`,
    fixHint: violations.length === 0 ? null : 'Capture excecao especifica sem pass silencioso e anote retorno de funcoes publicas; revalide com aegis check.',
    details: violations,
  });
}
