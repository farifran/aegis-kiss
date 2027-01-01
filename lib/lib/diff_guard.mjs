import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveGitHeadSha } from './contract_verifier.mjs';
import { runGitCommand } from './review_delta.mjs';
import { codeFilePattern, pythonFilePattern } from './static_checks.mjs';
import { typescriptAvailable } from './typescript_loader.mjs';
import { extractJsTsComments } from './workspace_skeleton.mjs';
import { isAstLanguageEnabled } from './ast_adapters.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';

const gitDiffTimeoutMs = 60_000;

function checkEslintCommentDirective(kind, clean, loc, violations) {
  if (kind === 'block') {
    if (/^\s*\*?\s*eslint-disable\b/iu.test(clean)) {
      violations.push(`diff_guard: diretiva de bloco /* eslint-disable */ proibida em ${loc}`);
    }
    return;
  }
  if (kind !== 'line') return;
  const m = clean.match(/^\s*eslint-disable(-next-line|-line)?\b(.*)$/iu);
  if (!m) return;
  const variant = m[1] ?? '';
  const rules = (m[2] ?? '').split(/\s+--/u)[0].trim();
  if (!variant) {
    violations.push(`diff_guard: supressão global '// eslint-disable' proibida em ${loc}`);
  } else if (!/^[a-z0-9@/_-]+(?:\s*,\s*[a-z0-9@/_-]+)*$/iu.test(rules)) {
    violations.push(`diff_guard: '// eslint-disable${variant}' sem regra específica nomeada em ${loc}`);
  }
}

function checkTsCommentDirectives(clean, loc, violations) {
  if (/@ts-ignore\b/u.test(clean)) violations.push(`diff_guard: diretiva '@ts-ignore' proibida em ${loc}`);
  if (/@ts-nocheck\b/u.test(clean)) violations.push(`diff_guard: diretiva '@ts-nocheck' proibida em ${loc}`);
  const exp = clean.match(/@ts-expect-error\b(.*)$/u);
  if (exp && exp[1].replace(/^[\s:-]+/u, '').trim().length < 8) {
    violations.push(`diff_guard: '@ts-expect-error' exige descrição >= 8 caracteres em ${loc}`);
  }
}

function checkCommentDirectives(kind, raw, loc, violations) {
  const clean = kind === 'block' ? raw.replace(/^\/\*/u, '').replace(/\*\/$/u, '') : raw.replace(/^\/\//u, '');
  checkEslintCommentDirective(kind, clean, loc, violations);
  checkTsCommentDirectives(clean, loc, violations);
}

function advancePythonStringState(line, idx, state) {
  if (state.tripleQuote) {
    if (!line.startsWith(state.tripleQuote, idx)) return idx + 1;
    state.tripleQuote = '';
    return idx + 3;
  }
  if (state.quote) {
    if (line[idx] === '\\') return idx + 2;
    if (line[idx] === state.quote) state.quote = '';
    return idx + 1;
  }
  return -1;
}

function scanPythonLineComment(line, state) {
  let i = 0;
  while (i < line.length) {
    const advanced = advancePythonStringState(line, i, state);
    if (advanced >= 0) { i = advanced; continue; }
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.tripleQuote = line.slice(i, i + 3);
      i += 3;
    } else if (line[i] === '"' || line[i] === "'") {
      state.quote = line[i];
      i += 1;
    } else if (line[i] === '#') {
      return line.slice(i + 1);
    } else {
      i += 1;
    }
  }
  if (!line.endsWith('\\')) state.quote = '';
  return null;
}

function checkPythonCommentDirectives(commentText, loc, violations) {
  for (const segment of commentText.split('#')) {
    const trimmed = segment.trim();
    if (/^noqa\s*:?$/iu.test(trimmed)) {
      violations.push(`diff_guard: supressão cega '# noqa' proibida em ${loc}`);
    } else if (/^ruff\s*:\s*noqa\s*:?$/iu.test(trimmed)) {
      violations.push(`diff_guard: supressão cega '# ruff: noqa' proibida em ${loc}`);
    } else if (/^type\s*:\s*ignore\s*$/iu.test(trimmed)) {
      violations.push(`diff_guard: supressão cega '# type: ignore' proibida em ${loc}`);
    } else if (/^pylint\s*:\s*disable\s*=\s*(?:[^,]*,\s*)*all(?:\s*,.*)?$/iu.test(trimmed)) {
      violations.push(`diff_guard: supressão cega '# pylint: disable=all' proibida em ${loc}`);
    }
  }
}

function inspectPythonDiffGuard(relPath, content, violations, addedLineSet) {
  const state = { tripleQuote: '', quote: '' };
  const lines = content.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const comment = scanPythonLineComment(lines[idx] ?? '', state);
    const lineNum = idx + 1;
    if (comment !== null && (!addedLineSet || addedLineSet.has(lineNum))) {
      checkPythonCommentDirectives(comment, `${relPath}:L${lineNum}`, violations);
    }
  }
}

// Sem IO para não-alvo ou conjunto vazio; null preserva "todas as linhas".
/**
 * @param {string} relPath
 * @param {Set<number> | null} addedLineSet
 */
function shouldSkipDiffGuardFile(relPath, addedLineSet) {
  if (addedLineSet !== null && addedLineSet.size === 0) return true;
  return !codeFilePattern.test(relPath) && !pythonFilePattern.test(relPath);
}

/**
 * Inspeciona comentários JS/TS/Python de um arquivo contra diretivas de supressão cegas.
 * @param {string} repositoryRoot
 * @param {string} relPath
 * @param {string[]} violations
 * @param {Set<number> | null | { addedLineSet?: Set<number> | null, astLanguages?: string[] | null }} [addedLineSet]
 */
export function inspectFileForDiffGuard(repositoryRoot, relPath, violations, addedLineSet = null) {
  if (addedLineSet && typeof addedLineSet === 'object' && !(addedLineSet instanceof Set)) {
    return inspectFileForDiffGuardWithOptions(repositoryRoot, relPath, violations, /** @type {{ addedLineSet?: Set<number> | null, astLanguages?: string[] | null }} */ (addedLineSet));
  }
  return inspectFileForDiffGuardWithOptions(repositoryRoot, relPath, violations, { addedLineSet, astLanguages: null });
}

function inspectFallbackComments(content, relPath, addedLineSet, violations) {
  content.split('\n').forEach((line, idx) => {
    if (addedLineSet && !addedLineSet.has(idx + 1)) return;
    const m = line.match(/\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/u);
    if (m) checkCommentDirectives(m[0].startsWith('/*') ? 'block' : 'line', m[0], `${relPath}:L${idx + 1}`, violations);
  });
}

function inspectAstComments({ relPath, content, selected, addedLineSet, violations }) {
  for (const comment of extractJsTsComments(relPath, content, { astLanguages: selected })) {
    const commentLines = comment.text.split('\n');
    for (let offset = 0; offset < commentLines.length; offset += 1) {
      const lineNum = comment.startLine + offset;
      if (addedLineSet && !addedLineSet.has(lineNum)) continue;
      checkCommentDirectives(comment.kind, commentLines[offset], `${relPath}:L${lineNum}`, violations);
    }
  }
}

/** @param {string} repositoryRoot @param {string} relPath @param {string[]} violations @param {{ addedLineSet?: Set<number> | null, astLanguages?: string[] | null }} [options] */
function inspectFileForDiffGuardWithOptions(repositoryRoot, relPath, violations, { addedLineSet = null, astLanguages = undefined } = {}) {
  if (shouldSkipDiffGuardFile(relPath, addedLineSet)) return;
  const absPath = resolve(repositoryRoot, relPath);
  if (!existsSync(absPath)) return;
  const content = readFileSync(absPath, 'utf8');
  const selected = astLanguages === undefined ? loadProjectConfig(repositoryRoot).astLanguages : astLanguages;
  if (codeFilePattern.test(relPath)) {
    if (!isAstLanguageEnabled(selected, 'typescript')) {
      inspectFallbackComments(content, relPath, addedLineSet, violations);
      return;
    }
    // Sem o pacote typescript, extractJsTsComments degrada para [] e a guarda
    // passaria cega (falso verde). Falha fechado, como no erro de git diff.
    if (!typescriptAvailable()) {
      violations.push(`diff_guard: pacote typescript indisponível para inspecionar comentários de ${relPath} (fail-closed; instale as dependências do Aegis).`);
      return;
    }
    inspectAstComments({ relPath, content, selected, addedLineSet, violations });
    return;
  }
  if (pythonFilePattern.test(relPath) && isAstLanguageEnabled(selected, 'python')) inspectPythonDiffGuard(relPath, content, violations, addedLineSet);
}

/**
 * Extrai números de linha adicionados por arquivo de um unified diff `-U0`.
 * @param {string} diffOutput
 * @param {Map<string, Set<number> | null>} addedByFile
 */
export function parseUnifiedDiffAddedLines(diffOutput, addedByFile) {
  let curFile = '';
  let curLine = 0;
  for (const raw of diffOutput.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      curFile = raw.slice(6);
      curLine = 0;
    } else if (raw.startsWith('@@ ')) {
      curLine = Number.parseInt(raw.match(/\+(\d+)/u)?.[1] ?? '0', 10);
    } else if (raw.startsWith('+') && !raw.startsWith('+++') && curFile && curLine > 0) {
      let lineSet = addedByFile.get(curFile);
      if (!lineSet) {
        lineSet = new Set();
        addedByFile.set(curFile, lineSet);
      }
      lineSet.add(curLine);
      curLine += 1;
    }
  }
}

function buildAddedLinesDiffArgs(diffRef, headRef, tracked) {
  return ['-c', 'core.quotepath=false', 'diff', '-U0', ...(headRef ? [diffRef, headRef] : [diffRef]), '--', ...tracked];
}

/**
 * Coleta as linhas adicionadas por arquivo via `git diff -U0` (fail-closed em erro de subprocesso git).
 * @param {{ repositoryRoot: string, targets: string[], baseCommitSha?: string | null, headRef?: string | null, untrackedFiles?: Set<string> }} options
 */
export function collectAddedLinesByFile({ repositoryRoot, targets, baseCommitSha = null, headRef = null, untrackedFiles = new Set() }) {
  const addedByFile = new Map();
  if (targets.length === 0) return { ok: true, addedByFile };

  const diffRef = baseCommitSha ?? resolveGitHeadSha(repositoryRoot);
  const tracked = [];
  for (const rel of targets) {
    if (!diffRef || untrackedFiles.has(rel)) addedByFile.set(rel, null);
    else tracked.push(rel);
  }

  if (tracked.length > 0 && diffRef) {
    const diffRes = runGitCommand(buildAddedLinesDiffArgs(diffRef, headRef, tracked), repositoryRoot, {
      trimOutput: false,
      timeoutMs: gitDiffTimeoutMs,
    });
    if (!diffRes.ok) {
      return { ok: false, addedByFile: null, error: 'falha ao executar git diff para inspecionar linhas adicionadas.' };
    }
    parseUnifiedDiffAddedLines(diffRes.output, addedByFile);
  }
  return { ok: true, addedByFile };
}

/**
 * Executa a guarda de diff sobre o mapa de linhas adicionadas, falhando fechado se `diffError` estiver presente.
 * @param {{
 *   repositoryRoot: string,
 *   addedByFile?: Map<string, Set<number> | null> | null,
 *   diffError?: string | null,
 *   astLanguages?: string[] | null,
 * }} options
 */
export function runDiffGuard({ repositoryRoot, addedByFile = null, diffError = null, astLanguages = undefined }) {
  const violations = [];
  if (diffError) return { ok: false, violations: [`diff_guard: ${diffError}`] };
  if (!addedByFile || addedByFile.size === 0) return { ok: true, violations };
  for (const [rel, addedSet] of addedByFile.entries()) {
    inspectFileForDiffGuard(repositoryRoot, rel, violations, { addedLineSet: addedSet, astLanguages: astLanguages ?? null });
  }
  return { ok: violations.length === 0, violations };
}
