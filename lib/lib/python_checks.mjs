import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeFilesWithAstAdapters, isAstLanguageEnabled } from './ast_adapters.mjs';
import { compareCodeUnits } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { readSafeUtf8Text } from './safe_fs.mjs';
import { pythonFilePattern } from './static_checks.mjs';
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
    resolve(projectDir, '.venv/Scripts', `${tool}.exe`),
    resolve(projectDir, '.venv/Scripts', tool),
    resolve(projectDir, 'venv/bin', tool),
    resolve(projectDir, 'venv/Scripts', `${tool}.exe`),
    resolve(projectDir, 'venv/Scripts', tool),
    resolve(repositoryRoot, '.venv/bin', tool),
    resolve(repositoryRoot, '.venv/Scripts', `${tool}.exe`),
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

function loadPythonRuleRecords(repositoryRoot, changedProductFiles) {
  const pyEntries = [...changedProductFiles]
    .filter((f) => pythonFilePattern.test(f))
    .sort(compareCodeUnits);
  const records = [];
  const violations = [];
  for (const f of pyEntries) {
    const relPath = normalizeRepoRelativePath(repositoryRoot, f);
    if (!relPath) {
      violations.push(`${String(f)}: caminho Python inválido ou fora da raiz do repositório`);
      continue;
    }
    const read = readSafeUtf8Text(resolve(repositoryRoot, relPath), { repositoryRoot });
    if (read.status === 'MISSING') continue;
    if (read.status !== 'OK' || read.text === null) {
      violations.push(`${relPath}: leitura segura falhou (${read.status})`);
      continue;
    }
    records.push({ path: relPath, text: read.text });
  }
  return { records, violations };
}

function collectPythonAnalysisViolations(records, analysis) {
  const violations = [];
  for (const r of records) {
    const degradedReason = analysis.degradedPaths.get(r.path);
    const entry = analysis.byPath.get(r.path);
    if (degradedReason) {
      violations.push(`${r.path}: adaptador AST Python indisponível (${degradedReason}); regras Python não verificadas`);
    } else if (!entry || !entry.ok) {
      violations.push(`${r.path}: falha ao parsear AST Python (erro de sintaxe ou saída inválida do adaptador)`);
    } else {
      violations.push(...entry.ruleViolations);
    }
  }
  return violations;
}

/** @param {{ repositoryRoot: string, changedProductFiles: string[], results: any[], pushStageResult: Function, astLanguages?: string[] | null }} options */
export function runPythonRulesStage({ repositoryRoot, changedProductFiles, results, pushStageResult, astLanguages = null }) {
  if (!isAstLanguageEnabled(astLanguages, 'python')) return;
  const { records, violations } = loadPythonRuleRecords(repositoryRoot, changedProductFiles);
  if (records.length === 0 && violations.length === 0) return;
  if (records.length > 0) {
    const analysis = analyzeFilesWithAstAdapters(records, { astLanguages });
    violations.push(...collectPythonAnalysisViolations(records, analysis));
  }
  pushStageResult(results, {
    name: 'python_rules',
    ok: violations.length === 0,
    failCode: 'PYTHON_RULES_FAILED',
    summary: violations.length === 0 ? 'limpo (except/retorno tipado)' : `${violations.length} violacao(oes) de regra Python`,
    fixHint: violations.length === 0 ? null : `Capture excecao especifica sem pass silencioso, corrija erros de sintaxe e anote retorno de funcoes publicas; revalide com ${aegisCommand} check.`,
    details: violations,
  });
}
