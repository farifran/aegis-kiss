import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildApiSurfaceStage } from './api_surface.mjs';
import { analyzeFilesWithAstAdapters, isReservedJsTsExtension } from './ast_adapters.mjs';
import { findForbiddenImportViolations, loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { buildCiMetaAndWarning, buildCiScopeStage, createTestReportSlot, evaluateCiReceipt, loadCiDiffContext } from './check_report.mjs';
import { checkDependencyFreeze } from './dependency_guard.mjs';
import { collectWorkspacePackageMap, findNearestPackageConfigDir, loadDeclaredPackagesForFile, loadRepoRelativeTsconfigAliases } from './monorepo_context.mjs';
import {
  countContractScenarios,
  extractAuthorizedPaths,
  extractScenarioIds,
  readSafeContractText,
  resolveGitHeadSha,
  validateContractStamp,
  verifyContractMarkdown,
} from './contract_verifier.mjs';
import {
  isHarnessRuntimePath,
  parseGitNameStatusZ,
  parseGitPorcelainZ,
  runGitStatusPorcelain,
} from './review_delta.mjs';
import {
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
} from './safe_fs.mjs';
import { parseStructuredTestReportFile } from './test_report_parser.mjs';
import { buildSanitizedEnv, buildSanitizedGitEnv, sanitizePathEnv } from './subprocess_env.mjs';
import {
  hasSymlinkComponent,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  isScopeIgnoredPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  sourceRootsLabel,
} from './workspace_observer.mjs';
import {
  extractActiveTestCases,
  extractAstIdentifierLines,
  extractAstImports,
  extractFileSymbols,
  extractJsTsComments,
  inspectTestFileAssertions,
} from './workspace_skeleton.mjs';
import { aegisCommand } from './command_name.mjs';

const stepTimeoutMs = 60_000;
const testStepTimeoutMs = 225_000;
const stepMaxBufferBytes = 10 * 1024 * 1024;
const maxSecretScanBytes = 512 * 1024;
const codeFilePattern = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
const pythonFilePattern = /\.(?:py|pyi)$/u;
const ignoredCheckDirs = new Set([
  'node_modules', '.git', '.github', '.harness', '.opencode', '.agents', '.vite', 'dist', 'build', 'coverage', '.turbo', '.next',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);
const skippedSecretFilenames = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum',
]);
const secretPatterns = [
  /\b(?:ghp|gho|ghs)_[A-Za-z0-9_]{30,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
];

function matchesScenarioId(title, id) {
  const canonicalRe = new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(id)}(?![A-Za-z0-9-]|_\\d)`, 'u');
  if (canonicalRe.test(title)) return true;
  const underscoreId = id.replaceAll('-', '_');
  if (underscoreId === id) return false;
  return new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(underscoreId)}(?![A-Za-z0-9-]|_\\d)`, 'iu').test(title);
}

function readNodeMajorVersion(candidate) {
  if (!existsSync(candidate)) return 0;
  try {
    const version = execFileSync(candidate, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      env: buildSanitizedEnv(null, { baseEnv: {} }),
    });
    const major = Number.parseInt(version, 10);
    return Number.isInteger(major) && major > 0 ? major : 0;
  } catch {
    return 0;
  }
}

function extractEnvPath(env) {
  return env && typeof env === 'object' && typeof env['PATH'] === 'string' ? env['PATH'] : '';
}

function findAlternateNodeRuntime(safePath, curDir, readMajor) {
  const bin = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of safePath.split(delimiter)) {
    if (!dir || dir === curDir) continue;
    const altMajor = readMajor(resolve(dir, bin));
    if (altMajor >= 22) return { preferredDir: dir, major: altMajor };
  }
  return null;
}

/**
 * @param {{
 *   env?: Record<string, string | undefined> | null,
 *   currentMajor?: number,
 *   execPath?: string,
 *   readMajor?: (candidate: string) => number,
 * }} [options]
 */
function probeLocalNodeRuntime(options = {}) {
  const {
    env = process.env,
    currentMajor = Number.parseInt(process.versions.node, 10),
    execPath = process.execPath,
    readMajor = readNodeMajorVersion,
  } = options;
  const safeMajor = Number.isInteger(currentMajor) ? currentMajor : Number.parseInt(process.versions.node, 10);
  if (safeMajor >= 22) return { preferredDir: null, major: safeMajor };
  const safePath = sanitizePathEnv(extractEnvPath(env));
  if (!safePath) return { preferredDir: null, major: safeMajor };
  return findAlternateNodeRuntime(safePath, dirname(execPath), readMajor) ?? { preferredDir: null, major: safeMajor };
}

function prependPreferredPathDir(rawPath, preferredDir, curDir) {
  const dirs = rawPath.split(delimiter).filter(Boolean);
  return [preferredDir, ...dirs.filter((d) => d !== preferredDir && d !== curDir)].join(delimiter);
}

function appendNodeWebstorageFlag(env, major) {
  const curNodeOpts = env['NODE_OPTIONS'] ?? '';
  if (major >= 25 && !curNodeOpts.includes('webstorage')) {
    env['NODE_OPTIONS'] = `${curNodeOpts ? `${curNodeOpts} ` : ''}--no-experimental-webstorage`;
  }
}

/**
 * @param {Record<string, string | null | undefined> | null} [overrides]
 * @param {{
 *   baseEnv?: Record<string, string | undefined> | null,
 *   nodeRuntime?: { preferredDir: string | null, major: number } | null,
 *   execPath?: string,
 * }} [options]
 */
function buildChildNodeEnv(overrides = null, options = {}) {
  const { baseEnv = process.env, nodeRuntime = null, execPath = process.execPath } = options;
  const env = buildSanitizedEnv(overrides, { baseEnv });
  const runtime = nodeRuntime ?? probeLocalNodeRuntime({ env, execPath });
  if (runtime.preferredDir) {
    env['PATH'] = prependPreferredPathDir(env['PATH'] ?? '', runtime.preferredDir, dirname(execPath));
  }
  appendNodeWebstorageFlag(env, runtime.major);
  return env;
}

/**
 * @param {{
 *   env?: Record<string, string | undefined> | null,
 *   currentMajor?: number,
 *   execPath?: string,
 *   readMajor?: (candidate: string) => number,
 * }} [options]
 */
export function describeLocalNodeRuntime(options = {}) {
  const { preferredDir, major } = probeLocalNodeRuntime(options);
  const envPrefix = [
    preferredDir ? `PATH="${preferredDir}:$PATH"` : null,
    major >= 25 ? 'NODE_OPTIONS="--no-experimental-webstorage"' : null,
  ].filter(Boolean).join(' ');
  return { preferredDir, major, envPrefix: envPrefix || null };
}

export function listDirtyPathsOutsideProduct(repositoryRoot) {
  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok || !statusRes.output) return [];
  const cfg = loadProjectConfig(repositoryRoot);
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const { entries } = parseGitPorcelainZ(statusRes.output);
  return entries
    .map((e) => e.path)
    .filter((p) => !isHarnessRuntimePath(p) && !isScopeIgnoredPath(p) && !isEditableProductPath(p, sourceRoots, cfg.protectedPaths));
}

function extractErrorMessage(error, errObj) {
  if (error instanceof Error) return error.message;
  if (errObj && 'message' in errObj) return errObj.message;
  return null;
}

function formatStepFailureOutput(error) {
  const errObj = error && typeof error === 'object' ? error : null;
  const stdoutPart = errObj && 'stdout' in errObj ? errObj.stdout : null;
  const stderrPart = errObj && 'stderr' in errObj ? errObj.stderr : null;
  const msgPart = extractErrorMessage(error, errObj);
  return [stdoutPart, stderrPart, msgPart]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .trim();
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {{
 *   trimOutput?: boolean,
 *   env?: Record<string, string | null | undefined> | null,
 *   timeoutMs?: number,
 *   nodeRuntime?: { preferredDir: string | null, major: number } | null,
 * }} [options]
 */
function runStep(command, args, cwd, { trimOutput = true, env = null, timeoutMs = stepTimeoutMs, nodeRuntime = null } = {}) {
  const effectiveEnv = command === 'git'
    ? buildSanitizedGitEnv(env)
    : buildChildNodeEnv(env, { nodeRuntime });
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: stepMaxBufferBytes,
      env: effectiveEnv,
    });
    return { ok: true, output: trimOutput ? stdout.trimEnd() : stdout };
  } catch (error) {
    return { ok: false, output: formatStepFailureOutput(error) };
  }
}

function collectFilesMatching(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoredCheckDirs.has(entry.name)) continue;
      collectFilesMatching(full, predicate, acc);
    } else if (entry.isFile() && predicate(full)) {
      acc.push(full);
    }
  }
  return acc;
}

function packageRootName(specifier) {
  if (!specifier || specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/') || specifier.startsWith('node:')) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

function matchesTsconfigAlias(specifier, aliases) {
  for (const alias of aliases) {
    if (alias.hasWildcard) {
      if (specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix)) return true;
    } else if (specifier === alias.prefix) {
      return true;
    }
  }
  return false;
}

function checkFileUndeclaredImports({ absFile, relPath, declared, pathAliases, violations }) {
  const content = readFileSync(absFile, 'utf8');
  const seenUndeclared = new Set();
  for (const imp of extractAstImports(relPath, content)) {
    const spec = imp.specifier;
    if (matchesTsconfigAlias(spec, pathAliases)) continue;
    const pkgRoot = packageRootName(spec);
    if (!pkgRoot || isBuiltin(spec) || isBuiltin(pkgRoot) || declared.has(pkgRoot) || seenUndeclared.has(pkgRoot)) continue;
    seenUndeclared.add(pkgRoot);
    violations.push(`undeclared_import: '${pkgRoot}' em ${relPath} (ausente em package.json)`);
  }
}

function checkFileHardcodedSecrets(absFile, relPath, violations) {
  if (isProductTestPath(relPath) || skippedSecretFilenames.has(basename(absFile))) return;
  if (statSync(absFile).size > maxSecretScanBytes) return;
  const buf = readFileSync(absFile);
  if (buf.includes(0)) return;
  const lines = buf.toString('utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? '';
    if (secretPatterns.some((re) => re.test(lineText))) {
      violations.push(`hardcoded_secret detectado em ${relPath}:L${i + 1}`);
    }
  }
}


function checkFileForbiddenImports({ absFile, relPath, archRules, pathAliases, workspacePackages, violations }) {
  if (isProductTestPath(relPath)) return;
  const content = readFileSync(absFile, 'utf8');
  const specifiers = extractAstImports(relPath, content).map((item) => item.specifier);
  violations.push(...findForbiddenImportViolations({
    rules: archRules, relPath, imports: specifiers, pathAliases, workspacePackages,
  }));
}

function checkStaticCodeFile({ absFile, relPath, repositoryRoot, projectDir, fallbackTsDir, archRules, hasForbidImportRules, workspacePackages, packageCache, dirCache, aliasesCache, violations }) {
  const tsDir = findNearestPackageConfigDir(repositoryRoot, relPath, 'tsconfig.json', dirCache) ?? fallbackTsDir;
  const fileAliases = loadRepoRelativeTsconfigAliases(repositoryRoot, tsDir, aliasesCache);
  const declared = loadDeclaredPackagesForFile(repositoryRoot, projectDir, relPath, { packageCache, dirCache, workspacePackages });
  if (declared) checkFileUndeclaredImports({ absFile, relPath, declared, pathAliases: fileAliases, violations });
  if (hasForbidImportRules) checkFileForbiddenImports({ absFile, relPath, archRules, pathAliases: fileAliases, workspacePackages, violations });
}

function resolveFallbackTsDir(repositoryRoot, projectDir) {
  const rel = relative(resolve(repositoryRoot), resolve(projectDir)).replaceAll(sep, '/');
  return rel && !rel.startsWith('..') && rel !== '.' ? rel : '';
}

/**
 * Verificações mecânicas puras em Node/AST (0 dependências externas, portátil):
 *  - imports bare não declarados em package.json (respeitando node builtins, paths do tsconfig.json e monorepo)
 *  - fronteiras arquiteturais [forbid-import: ...] de ARCHITECTURE.md (relativos, aliases TS e pacotes do workspace)
 *  - segredos hardcoded (chaves API / private keys) em código de produto
 * @param {{ repositoryRoot: string, existingRoots: string[], projectDir?: string, protectedPaths?: string[] }} options
 */
function runStaticChecks({ repositoryRoot, existingRoots, projectDir = repositoryRoot, protectedPaths = [] }) {
  const violations = [];
  const archRules = loadArchitectureRulesOrNull(repositoryRoot) ?? [];
  const hasForbidImportRules = archRules.some((r) => r.level === 'hard' && Array.isArray(r.forbidImports) && r.forbidImports.length > 0);
  const allFiles = [];
  for (const rootRel of existingRoots) collectFilesMatching(resolve(repositoryRoot, rootRel), () => true, allFiles);
  allFiles.sort(compareCodeUnits);

  const relFiles = allFiles.map((absFile) => relative(repositoryRoot, absFile).replaceAll(sep, '/'));
  const ctx = {
    repositoryRoot, projectDir, fallbackTsDir: resolveFallbackTsDir(repositoryRoot, projectDir), archRules,
    hasForbidImportRules, workspacePackages: collectWorkspacePackageMap(repositoryRoot, relFiles),
    packageCache: new Map(), dirCache: new Map(), aliasesCache: new Map(), violations,
  };
  for (let i = 0; i < allFiles.length; i += 1) {
    const absFile = allFiles[i];
    const relPath = relFiles[i] ?? '';
    if (!absFile || !relPath || isProtectedPath(relPath, protectedPaths)) continue;
    if (codeFilePattern.test(absFile)) checkStaticCodeFile({ ...ctx, absFile, relPath });
    checkFileHardcodedSecrets(absFile, relPath, violations);
  }
  return { ok: violations.length === 0, violations };
}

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

/**
 * @param {string} repositoryRoot
 * @param {string} relPath
 * @param {string[]} violations
 * @param {Set<number> | null} [addedLineSet]
 */
function inspectFileForDiffGuard(repositoryRoot, relPath, violations, addedLineSet = null) {
  const absPath = resolve(repositoryRoot, relPath);
  if (!existsSync(absPath)) return;
  const content = readFileSync(absPath, 'utf8');
  if (codeFilePattern.test(relPath)) {
    for (const comment of extractJsTsComments(relPath, content)) {
      const commentLines = comment.text.split('\n');
      for (let offset = 0; offset < commentLines.length; offset += 1) {
        const lineNum = comment.startLine + offset;
        if (addedLineSet && !addedLineSet.has(lineNum)) continue;
        checkCommentDirectives(comment.kind, commentLines[offset], `${relPath}:L${lineNum}`, violations);
      }
    }
    return;
  }
  if (pythonFilePattern.test(relPath)) inspectPythonDiffGuard(relPath, content, violations, addedLineSet);
}

function parseUnifiedDiffAddedLines(diffOutput, addedByFile) {
  let curFile = '';
  let curLine = 0;
  for (const raw of diffOutput.split('\n')) {
    if (raw.startsWith('+++ b/')) {
      curFile = raw.slice(6);
      curLine = 0;
    } else if (raw.startsWith('@@ ')) {
      curLine = Number.parseInt(raw.match(/\+(\d+)/u)?.[1] ?? '0', 10);
    } else if (raw.startsWith('+') && !raw.startsWith('+++') && curFile && curLine > 0) {
      if (!addedByFile.has(curFile)) addedByFile.set(curFile, new Set());
      addedByFile.get(curFile).add(curLine);
      curLine += 1;
    }
  }
}

function buildAddedLinesDiffArgs(diffRef, headRef, tracked) {
  return ['-c', 'core.quotepath=false', 'diff', '-U0', ...(headRef ? [diffRef, headRef] : [diffRef]), '--', ...tracked];
}

/** @param {{ repositoryRoot: string, targets: string[], baseCommitSha?: string | null, headRef?: string | null, untrackedFiles?: Set<string> }} options */
function collectAddedLinesByFile({ repositoryRoot, targets, baseCommitSha = null, headRef = null, untrackedFiles = new Set() }) {
  const addedByFile = new Map();
  if (targets.length === 0) return { ok: true, addedByFile };

  const diffRef = baseCommitSha ?? resolveGitHeadSha(repositoryRoot);
  const tracked = [];
  for (const rel of targets) {
    if (!diffRef || untrackedFiles.has(rel)) addedByFile.set(rel, null);
    else tracked.push(rel);
  }

  if (tracked.length > 0 && diffRef) {
    const diffRes = runStep('git', buildAddedLinesDiffArgs(diffRef, headRef, tracked), repositoryRoot, { trimOutput: false });
    if (!diffRes.ok) {
      return { ok: false, addedByFile: null, error: 'falha ao executar git diff para inspecionar linhas adicionadas.' };
    }
    parseUnifiedDiffAddedLines(diffRes.output, addedByFile);
  }
  return { ok: true, addedByFile };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   addedByFile?: Map<string, Set<number> | null> | null,
 *   diffError?: string | null,
 * }} options
 */
function runDiffGuard({ repositoryRoot, addedByFile = null, diffError = null }) {
  const violations = [];
  if (diffError) return { ok: false, violations: [`diff_guard: ${diffError}`] };
  if (!addedByFile || addedByFile.size === 0) return { ok: true, violations };
  for (const [rel, addedSet] of addedByFile.entries()) {
    inspectFileForDiffGuard(repositoryRoot, rel, violations, addedSet);
  }
  return { ok: violations.length === 0, violations };
}

const packageBinCandidates = (name) => ['../..', '../../..', '../../../..']
  .map((up) => resolve(import.meta.dirname, up, 'node_modules/.bin', name));
const resolveEslintCommand = (root) => [
  resolve(root, 'node_modules/.bin/eslint'),
  ...packageBinCandidates('eslint'),
].find(existsSync) ?? 'eslint';

const resolveProjectTsconfigPath = (projectDir) => [
  resolve(projectDir, 'tsconfig.app.json'),
  resolve(projectDir, 'tsconfig.json'),
].find(existsSync) ?? 'NONE';

function selectDiffEslintTargets(addedByFile) {
  const targets = [];
  for (const [rel, addedSet] of addedByFile.entries()) {
    if (codeFilePattern.test(rel) && (addedSet === null || addedSet.size > 0)) {
      targets.push(rel);
    }
  }
  return targets;
}

function resolveUniversalEslintConfigPath(repositoryRoot) {
  const repoConfig = resolve(repositoryRoot, 'eslint.config.js');
  const harnessConfig = resolve(import.meta.dirname, '../../eslint.config.js');
  const hasRepoEslintDeps = existsSync(resolve(repositoryRoot, 'node_modules/@eslint/js'));
  const configPath = (existsSync(repoConfig) && hasRepoEslintDeps) ? repoConfig : harnessConfig;
  return existsSync(configPath) ? configPath : null;
}

function parseUniversalEslintOutput(res) {
  if (res.error || res.status === 2) {
    const errText = [res.stderr, res.error?.message].filter((s) => typeof s === 'string' && s.trim()).join(' ').trim();
    return { ok: false, error: `eslint_diff: falha ao executar ESLint universal (${errText || `exit ${res.status}`})`, parsed: null };
  }
  try {
    return { ok: true, error: null, parsed: JSON.parse(res.stdout || '[]') };
  } catch {
    const errText = [res.stderr, res.stdout].filter((s) => typeof s === 'string' && s.trim()).join(' ').slice(0, 240);
    return { ok: false, error: `eslint_diff: saída JSON inválida do ESLint universal (${errText})`, parsed: null };
  }
}

function isEslintMessageCovered(msg, addedSet) {
  if (!addedSet) return true;
  const line = Number.isInteger(msg.line) ? msg.line : null;
  if (line !== null) return addedSet.has(line);
  return Boolean(msg.fatal);
}

function recordUniversalEslintMessage({ msg, rel, addedSet, violations, lintWarnings }) {
  const isError = Boolean(msg?.fatal) || msg?.severity === 2;
  const isWarn = !isError && msg?.severity === 1;
  if ((!isError && !isWarn) || !isEslintMessageCovered(msg, addedSet)) return;
  const line = Number.isInteger(msg.line) ? msg.line : '?';
  const ruleTag = msg.ruleId ? ` [${msg.ruleId}]` : '';
  const formatted = `${rel}:L${line}${ruleTag} ${msg.message}`;
  if (isError) violations.push(formatted);
  else lintWarnings.push(`eslint_diff: ${formatted}`);
}

function collectUniversalEslintFindings({ parsed, realRoot, addedByFile }) {
  const violations = [];
  const lintWarnings = [];
  for (const fileResult of Array.isArray(parsed) ? parsed : []) {
    const rawFile = fileResult?.filePath;
    if (!rawFile) continue;
    const abs = existsSync(rawFile) ? realpathSync(rawFile) : resolve(rawFile);
    const rel = relative(realRoot, abs).replaceAll(sep, '/');
    if (!addedByFile.has(rel)) continue;
    const addedSet = addedByFile.get(rel);
    for (const msg of Array.isArray(fileResult.messages) ? fileResult.messages : []) {
      recordUniversalEslintMessage({ msg, rel, addedSet, violations, lintWarnings });
    }
  }
  return { violations, lintWarnings };
}

function resolveRealPathOrAbs(dirPath) {
  return existsSync(dirPath) ? realpathSync(dirPath) : resolve(dirPath);
}

/**
 * Executa as regras universais do eslint.config.js do Aegis apenas sobre as linhas adicionadas
 * (ou arquivos novos inteiros) quando o projeto delega `lintCommand` em project.json.
 * @param {{
 *   repositoryRoot: string,
 *   projectDir: string,
 *   existingRoots: string[],
 *   addedByFile?: Map<string, Set<number> | null> | null,
 *   diffError?: string | null,
 *   nodeRuntime?: { preferredDir: string | null, major: number } | null,
 * }} options
 */
function runDiffAwareUniversalEslint({ repositoryRoot, projectDir, existingRoots, addedByFile = null, diffError = null, nodeRuntime = null }) {
  if (diffError) return { skipped: false, ok: false, violations: [`eslint_diff: ${diffError}`] };
  const targets = addedByFile && existingRoots.length > 0 ? selectDiffEslintTargets(addedByFile) : [];
  const configPath = targets.length > 0 ? resolveUniversalEslintConfigPath(repositoryRoot) : null;
  if (!configPath) return { skipped: true, ok: true, violations: [] };

  const realRoot = resolveRealPathOrAbs(repositoryRoot);
  const realProjectDir = resolveRealPathOrAbs(projectDir);
  const res = spawnSync(resolveEslintCommand(realRoot), ['--config', configPath, '--format', 'json', ...targets], {
    cwd: realRoot,
    encoding: 'utf8',
    timeout: stepTimeoutMs,
    maxBuffer: stepMaxBufferBytes,
    env: buildChildNodeEnv({
      AEGIS_SRC_DIRS: existingRoots.join(','),
      AEGIS_ESLINT_INCLUDE_DELEGATED: '1',
      AEGIS_TSCONFIG_PATH: resolveProjectTsconfigPath(realProjectDir),
    }, { nodeRuntime }),
  });
  const parsedOutput = parseUniversalEslintOutput(res);
  if (parsedOutput.error) return { skipped: false, ok: false, violations: [parsedOutput.error] };
  const { violations, lintWarnings } = collectUniversalEslintFindings({ parsed: parsedOutput.parsed, realRoot, addedByFile });
  return { skipped: false, ok: violations.length === 0, violations, warnings: lintWarnings };
}

function normalizeScopeAllowPaths({ repositoryRoot, allowPaths, sourceRoots, protectedPaths, violations }) {
  const normalizedAllow = [];
  for (const raw of allowPaths) {
    const rel = normalizeRepoRelativePath(repositoryRoot, raw);
    if (!rel || !isEditableProductPath(rel, sourceRoots, protectedPaths) || sourceRoots.includes(rel)) {
      violations.push(`--allow inválido fora da fronteira (${sourceRootsLabel(sourceRoots)}): ${raw}`);
    } else {
      normalizedAllow.push(rel);
    }
  }
  return normalizedAllow;
}

function loadChangedGitEntries(repositoryRoot, baseCommitSha) {
  if (baseCommitSha) {
    const diffRes = runStep('git', ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', baseCommitSha], repositoryRoot, { trimOutput: false });
    const untRes = runStep('git', ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], repositoryRoot, { trimOutput: false });
    if (!diffRes.ok || !untRes.ok) {
      return { ok: false, error: 'Falha ao executar git diff/ls-files contra baseCommitSha; não é possível validar fronteira de escopo.', changedEntries: [], untrackedFiles: new Set() };
    }
    const merged = new Map(parseGitNameStatusZ(diffRes.output).map((item) => [item.path, item]));
    const untrackedFiles = new Set();
    for (const rel of untRes.output.split('\0').filter(Boolean)) {
      untrackedFiles.add(rel);
      if (!merged.has(rel)) merged.set(rel, { path: rel, deleted: false });
    }
    return { ok: true, error: null, changedEntries: [...merged.values()], untrackedFiles };
  }
  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok) {
    return { ok: false, error: 'Falha ao executar git status; não é possível validar fronteira de escopo.', changedEntries: [], untrackedFiles: new Set() };
  }
  const { entries, untrackedFiles } = parseGitPorcelainZ(statusRes.output);
  return { ok: true, error: null, changedEntries: entries, untrackedFiles };
}

function resolveScopeAuthorizedPaths({ normalizedAllow, hasContract, contractText, sourceRoots, repositoryRoot, protectedPaths }) {
  if (normalizedAllow.length > 0) return normalizedAllow;
  if (!hasContract) return [];
  return extractAuthorizedPaths(contractText ?? '', sourceRoots, repositoryRoot, protectedPaths).authorizedPaths;
}

function checkAuthorizedScopeEntry({ relPath, isTest, isDeleted, authorizedPaths, allowActive, violations }) {
  if (authorizedPaths.length === 0) return;
  const sourceLabel = allowActive ? '--allow' : 'contract.md';
  if (!isPathCovered(relPath, authorizedPaths)) {
    violations.push(`${relPath} alterado fora dos arquivos autorizados em ${sourceLabel}`);
  } else if (isTest && isDeleted && !authorizedPaths.includes(relPath)) {
    violations.push(`Exclusão de arquivo de teste não autorizada explicitamente em ${sourceLabel}: ${relPath}`);
  }
}

function classifyChangedScopeEntries({ repositoryRoot, changedEntries, sourceRoots, protectedPaths, normalizedOutside, authorizedPaths, allowActive, violations }) {
  const changedProductFiles = [];
  const changedTestFiles = [];
  const changedInProductRoots = [];
  const scopedChangedFiles = [];
  const allowedOutsideFiles = [];
  for (const { path: relPath, deleted } of changedEntries) {
    if (isHarnessRuntimePath(relPath) || isScopeIgnoredPath(relPath)) continue;
    scopedChangedFiles.push(relPath);
    if (normalizedOutside.has(relPath)) allowedOutsideFiles.push(relPath);
    if (!isEditableProductPath(relPath, sourceRoots, protectedPaths)) {
      if (!normalizedOutside.has(relPath)) violations.push(`FORA DA FRONTEIRA (${sourceRootsLabel(sourceRoots)}): ${relPath} alterado sem permissão`);
      continue;
    }
    if (hasSymlinkComponent(repositoryRoot, relPath)) {
      violations.push(`SYMLINK proibido na fronteira de produto: ${relPath}`);
      continue;
    }
    changedInProductRoots.push(relPath);
    const absPath = resolve(repositoryRoot, relPath);
    const isTest = isProductTestPath(relPath);
    const isDeleted = deleted || !existsSync(absPath);
    if (isTest && !isDeleted) changedTestFiles.push(absPath);
    else if (!isTest) changedProductFiles.push(relPath);
    checkAuthorizedScopeEntry({ relPath, isTest, isDeleted, authorizedPaths, allowActive, violations });
  }
  return { changedProductFiles, changedTestFiles, changedInProductRoots, scopedChangedFiles, allowedOutsideFiles };
}

function warnIfHeadAdvanced(repositoryRoot, baseCommitSha, warnings) {
  if (!baseCommitSha) return;
  const currentHead = resolveGitHeadSha(repositoryRoot);
  if (currentHead && currentHead !== baseCommitSha) {
    warnings.push(
      `HEAD atual (${currentHead.slice(0, 12)}) avançou desde o selo (${baseCommitSha.slice(0, 12)}). Se houve git pull ou commit manual, reexecute ${aegisCommand} brief e ${aegisCommand} verify-contract; caso contrário, reverta commits/arquivos fora do escopo.`,
    );
  }
}

function checkScopeCompletenessErrors({ repositoryRoot, contractPath, sourceRoots, hasContract, allowActive, changedInProductRoots, authorizedPaths, violations }) {
  if (hasContract && !allowActive && changedInProductRoots.length === 0) {
    violations.push(`Nenhuma alteração encontrada nas raízes de produto (${sourceRootsLabel(sourceRoots)}) sob contract.md ativo.`);
    return;
  }
  if (changedInProductRoots.length > 0 && authorizedPaths.length === 0) {
    violations.push(hasContract
      ? `contract.md ativo não declara caminhos autorizados em ${sourceRootsLabel(sourceRoots)} para: ${changedInProductRoots.join(', ')}`
      : `Alterações em ${sourceRootsLabel(sourceRoots)} sem contract.md ativo nem --allow (${changedInProductRoots.join(', ')})`);
    return;
  }
  if (hasContract && !allowActive && changedInProductRoots.length > 0) {
    const structural = verifyContractMarkdown({ repositoryRoot, contractPath, sourceRoots, skipFileLineChecks: true });
    if (!structural.ok) violations.push(...structural.errors.map((err) => `Contrato inválido: ${err}`));
  }
}

function validateScopeCompleteness(params) {
  if (params.violations.length === 0) {
    checkScopeCompletenessErrors(params);
  }
  if (params.violations.length > 0) {
    warnIfHeadAdvanced(params.repositoryRoot, params.baseCommitSha, params.warnings);
  }
}

/**
 * Vigia o escopo git do repositório (ancorado em baseCommitSha quando houver contrato validado, fail-closed).
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   sourceRoots: string[],
 *   protectedPaths?: string[],
 *   allowPaths?: string[],
 *   allowOutsidePaths?: string[],
 * }} options
 */
function checkGitScope({ repositoryRoot, contractPath, sourceRoots, protectedPaths = [], allowPaths = [], allowOutsidePaths = [] }) {
  const violations = [];
  const warnings = [];
  let baseCommitSha = null;
  const failScope = (msg) => {
    violations.push(msg);
    return {
      skipped: false, ok: false, changedProductFiles: [], changedTestFiles: [],
      scopedChangedFiles: [], allowedOutsideFiles: [], baseCommitSha, untrackedFiles: new Set(), violations, warnings,
    };
  };

  const normalizedAllow = normalizeScopeAllowPaths({ repositoryRoot, allowPaths, sourceRoots, protectedPaths, violations });
  const normalizedOutside = new Set(allowOutsidePaths.map((raw) => normalizeRepoRelativePath(repositoryRoot, raw)).filter(Boolean));
  if (!runStep('git', ['rev-parse', '--is-inside-work-tree'], repositoryRoot).ok) {
    return failScope('Repositório git ausente ou inacessível; não é possível validar fronteira de escopo (use --skip-diff se intencional).');
  }

  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'SYMLINK_OR_INVALID') violations.push('contract.md não pode ser symlink ou não-arquivo.');
  const hasContract = contractRead.status === 'OK';
  const allowActive = normalizedAllow.length > 0;

  if (hasContract && allowActive) {
    warnings.push('--allow ativo: contract.md presente foi desativado para esta checagem.');
  } else if (hasContract) {
    const stampCheck = validateContractStamp({ repositoryRoot, contractPath, sourceRoots });
    if (!stampCheck.ok) violations.push(stampCheck.reason);
    else baseCommitSha = stampCheck.baseCommitSha;
  }

  const loaded = loadChangedGitEntries(repositoryRoot, baseCommitSha);
  if (loaded.error) return failScope(loaded.error);

  const authorizedPaths = resolveScopeAuthorizedPaths({
    normalizedAllow, hasContract, contractText: contractRead.text, sourceRoots, repositoryRoot, protectedPaths,
  });
  const { changedProductFiles, changedTestFiles, changedInProductRoots, scopedChangedFiles, allowedOutsideFiles } = classifyChangedScopeEntries({
    repositoryRoot, changedEntries: loaded.changedEntries, sourceRoots, protectedPaths, normalizedOutside, authorizedPaths, allowActive, violations,
  });
  validateScopeCompleteness({
    repositoryRoot, contractPath, sourceRoots, hasContract, allowActive, changedInProductRoots, authorizedPaths, baseCommitSha, violations, warnings,
  });
  return {
    skipped: false, ok: violations.length === 0, changedProductFiles, changedTestFiles,
    scopedChangedFiles, allowedOutsideFiles, baseCommitSha, untrackedFiles: loaded.untrackedFiles, violations, warnings,
  };
}

function compactErrorLines(rawOutput, maxLines = 15, { fromTail = false } = {}) {
  const lines = rawOutput
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length <= maxLines) return lines;
  if (fromTail) {
    return [`... (+${lines.length - maxLines} linhas anteriores omitidas)`, ...lines.slice(-maxLines)];
  }
  return [...lines.slice(0, maxLines), `... (+${lines.length - maxLines} linhas omitidas)`];
}

function resolveTestFileAbsolutePath(raw, repositoryRoot, projectDir) {
  if (isAbsolute(raw)) return resolve(raw);
  const repoCandidate = resolve(repositoryRoot, raw);
  return existsSync(repoCandidate) ? repoCandidate : resolve(projectDir, raw);
}

function createTestPathNormalizer(repositoryRoot, projectDir = repositoryRoot) {
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  return (filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) return '';
    let raw = filePath.trim();
    if (raw.startsWith('file://')) {
      try { raw = fileURLToPath(raw); } catch { /* mantém raw */ }
    }
    let abs = resolveTestFileAbsolutePath(raw, repositoryRoot, projectDir);
    if (existsSync(abs)) abs = realpathSync(abs);
    const rel = relative(realRoot, abs);
    return (sep === '\\' ? rel.replaceAll('\\', '/') : rel).replace(/^\.\//u, '');
  };
}

function resolveExistingCandidatePath(repositoryRoot, projectDir, relCandidate, normalizePath) {
  const repoPath = resolve(repositoryRoot, relCandidate);
  if (existsSync(repoPath)) return normalizePath(repoPath);
  if (projectDir !== repositoryRoot) {
    const projPath = resolve(projectDir, relCandidate);
    if (existsSync(projPath)) return normalizePath(projPath);
  }
  return null;
}

function createClassnameFileResolver(repositoryRoot, projectDir, normalizePath) {
  return (classname) => {
    const parts = String(classname ?? '').trim().split('.').filter(Boolean);
    if (parts.length === 0) return null;
    for (let len = parts.length; len >= 1; len -= 1) {
      const relCandidate = `${parts.slice(0, len).join('/')}.py`;
      const existing = resolveExistingCandidatePath(repositoryRoot, projectDir, relCandidate, normalizePath);
      if (existing !== null) return existing;
    }
    return normalizePath(`${parts.join('/')}.py`);
  };
}


function isPythonBin(bin) {
  return /^python(?:3(?:\.\d+)?)?(?:\.exe)?$/u.test(bin);
}

function detectJsTestRunnerBin(bin, arg1) {
  if (bin === 'vitest' || bin === 'vitest.cmd' || (bin === 'npx' && arg1 === 'vitest')) return 'vitest';
  if (bin === 'jest' || bin === 'jest.cmd' || (bin === 'npx' && arg1 === 'jest')) return 'jest';
  return null;
}

function isPytestCommand(bin, cmd) {
  if (bin === 'pytest' || bin === 'pytest.exe') return true;
  if (isPythonBin(bin) && cmd[1] === '-m' && cmd[2] === 'pytest') return true;
  return (bin === 'uv' || bin === 'poetry') && cmd[1] === 'run' && cmd[2] === 'pytest';
}

function detectDirectTestRunner(cmd) {
  if (!Array.isArray(cmd) || cmd.length === 0) return null;
  const bin = basename(cmd[0]).toLowerCase();
  const jsRunner = detectJsTestRunnerBin(bin, cmd[1]);
  if (jsRunner) return jsRunner;
  return isPytestCommand(bin, cmd) ? 'pytest' : null;
}

function findExplicitJunitXmlArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--junitxml=')) return arg.slice('--junitxml='.length);
    if (arg === '--junitxml' && i + 1 < args.length) return args[i + 1];
  }
  return null;
}

function matchScenarioTitles(scenarioIds, titles) {
  const candidates = scenarioIds.map((id) => titles.flatMap((t, idx) => (matchesScenarioId(t, id) ? [idx] : [])));
  const owner = new Map();
  const tryMatch = (si, seen) => candidates[si].some((ti) => {
    if (seen.has(ti)) return false;
    seen.add(ti);
    if (!owner.has(ti) || tryMatch(owner.get(ti), seen)) { owner.set(ti, si); return true; }
    return false;
  });
  for (let i = 0; i < candidates.length; i += 1) tryMatch(i, new Set());
  if (owner.size < scenarioIds.length) return null;
  return new Map([...owner.entries()].map(([ti, si]) => [scenarioIds[si], ti]));
}

function buildScenarioTrace(scenarioIds, entries) {
  const matched = matchScenarioTitles(scenarioIds, entries.map((e) => e.title));
  if (!matched) return [];
  return scenarioIds.map((id) => { const e = entries[matched.get(id) ?? -1]; return { id, status: 'passed', file: e.file, title: e.title }; });
}

function checkScenarioCoverage({ scenarios, scenarioIds, titles, contextLabel, target, enforceDistinct = true }) {
  if (scenarios > 0 && titles.length < scenarios) {
    target.push(`contract.md define ${scenarios} cenário(s), mas apenas ${titles.length} caso(s) folha ${contextLabel}`);
  }
  if (scenarioIds.length === 0) return;
  const missing = scenarioIds.filter((id) => !titles.some((t) => matchesScenarioId(t, id)));
  if (missing.length > 0) {
    target.push(`Cenários do contract.md ausentes nos títulos folha ${contextLabel}: ${missing.join(', ')}`);
    return;
  }
  if (enforceDistinct && !matchScenarioTitles(scenarioIds, titles)) {
    target.push(`Cada cenário AC-* do contract.md exige um caso de teste folha distinto (${scenarioIds.join(', ')}).`);
  }
}

function resolveCustomTestReportPath(repositoryRoot, projectDir, testReportFile) {
  if (!testReportFile) return null;
  const repoCandidate = resolve(repositoryRoot, testReportFile);
  return existsSync(repoCandidate) ? repoCandidate : resolve(projectDir, testReportFile);
}

const staleReportWarningText = 'Relatório estruturado stale não foi removido com segurança e será ignorado (testReportFile); aplicando fallback AST.';

function removeStaleCustomTestReports({ repositoryRoot, projectDir, testReportFile }) {
  if (!testReportFile) return null;
  const candidates = [...new Set([resolve(repositoryRoot, testReportFile), resolve(projectDir, testReportFile)])];
  for (const candidate of candidates) {
    try {
      const removal = removeSafePath(candidate, { repositoryRoot, throwOnUnsafe: false });
      if (removal.status === 'UNSAFE_PATH') return staleReportWarningText;
    } catch {
      return staleReportWarningText;
    }
  }
  return null;
}

function executeConfiguredTests({ repositoryRoot, projectDir, projectConfig, runtimeReportPath, stepOpts, selectedRelFiles }) {
  const [bin, ...args] = projectConfig.testCommand;
  const kind = detectDirectTestRunner(projectConfig.testCommand);
  const selected = selectedRelFiles ?? [];
  if (kind === 'vitest') {
    return { res: runStep(bin, [...args, ...selected, '--reporter=default', '--reporter=json', `--outputFile.json=${runtimeReportPath}`], projectDir, stepOpts), reportPath: runtimeReportPath, direct: true, staleReportWarning: null };
  }
  if (kind === 'jest') {
    return { res: runStep(bin, [...args, ...selected, '--json', `--outputFile=${runtimeReportPath}`], projectDir, stepOpts), reportPath: runtimeReportPath, direct: true, staleReportWarning: null };
  }
  if (kind === 'pytest') {
    const explicitXml = findExplicitJunitXmlArg(args);
    const xmlPath = explicitXml
      ? resolveCustomTestReportPath(repositoryRoot, projectDir, explicitXml)
      : resolve(repositoryRoot, '.harness/runtime/test-report.xml');
    if (!explicitXml && xmlPath) rmSync(xmlPath, { force: true });
    const pytestArgs = [...(explicitXml ? args : [...args, `--junitxml=${xmlPath}`]), ...selected];
    return { res: runStep(bin, pytestArgs, projectDir, stepOpts), reportPath: xmlPath, direct: true, staleReportWarning: null };
  }
  const staleReportWarning = removeStaleCustomTestReports({
    repositoryRoot, projectDir, testReportFile: projectConfig.testReportFile,
  });
  const res = runStep(bin, args, projectDir, stepOpts);
  const reportPath = staleReportWarning === null
    ? resolveCustomTestReportPath(repositoryRoot, projectDir, projectConfig.testReportFile)
    : null;
  return { res, reportPath, direct: false, staleReportWarning };
}


function executeProductTests({ repositoryRoot, projectDir, projectConfig, productTests, runtimeReportPath, nodeRuntime, selectedRelFiles = null }) {
  mkdirSync(dirname(runtimeReportPath), { recursive: true });
  rmSync(runtimeReportPath, { force: true });
  const env = { TZ: 'UTC', NODE_ENV: process.env['NODE_ENV'] || 'test', CI: 'true', AEGIS_ROOT: '' };
  const stepOpts = { env, timeoutMs: testStepTimeoutMs, nodeRuntime };

  if (Array.isArray(projectConfig.testCommand)) {
    return executeConfiguredTests({ repositoryRoot, projectDir, projectConfig, runtimeReportPath, stepOpts, selectedRelFiles });
  }

  const hasTsTests = productTests.some((f) => /\.(?:ts|tsx|mts|cts)$/u.test(f));
  const reporterUrl = pathToFileURL(resolve(import.meta.dirname, 'node_test_reporter.mjs')).href;
  const nodeArgs = [
    ...(hasTsTests ? ['--import', 'tsx'] : []),
    '--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${runtimeReportPath}`,
    ...productTests,
  ];
  return { res: runStep('node', nodeArgs, repositoryRoot, stepOpts), reportPath: runtimeReportPath, direct: true, staleReportWarning: null };
}

function buildProductAstAnalysis({ repositoryRoot, productTests, changedProductFiles, normalizePath, astAdapters }) {
  const byRelPath = new Map();
  for (const absTest of productTests) {
    const rel = normalizePath(absTest);
    if (!isReservedJsTsExtension(extname(rel)) && existsSync(absTest) && !byRelPath.has(rel)) {
      byRelPath.set(rel, readFileSync(absTest, 'utf8'));
    }
  }
  for (const rel of changedProductFiles) {
    if (isReservedJsTsExtension(extname(rel)) || byRelPath.has(rel)) continue;
    const abs = resolve(repositoryRoot, rel);
    if (existsSync(abs)) byRelPath.set(rel, readFileSync(abs, 'utf8'));
  }
  const records = [...byRelPath.entries()]
    .sort((a, b) => compareCodeUnits(a[0], b[0]))
    .map(([path, text]) => ({ path, text }));
  return analyzeFilesWithAstAdapters(records, { astAdapters });
}

function inspectTestFiles(testPaths, normalizePath, astOptions = {}) {
  const activeTestTitles = testPaths.flatMap((f) => extractActiveTestCases(normalizePath(f), readFileSync(f, 'utf8'), astOptions).titles);
  return { declaredTestCases: activeTestTitles.length, activeTestTitles };
}

function extractImportTargetStem(specifier) {
  const clean = specifier.replace(codeFilePattern, '').replace(/\.(?:py|pyi|go|rs)$/u, '');
  return clean.split(/[/.]/u).filter(Boolean).pop() ?? null;
}

function collectTestReferenceIndex(changedTestFiles, normalizePath, astOptions = {}) {
  const testIds = new Set();
  const testImportStems = new Set();
  for (const absTest of changedTestFiles) {
    const rel = normalizePath(absTest);
    const content = readFileSync(absTest, 'utf8');
    for (const id of extractAstIdentifierLines(rel, content, astOptions).keys()) testIds.add(id);
    for (const imp of extractAstImports(rel, content, astOptions)) {
      const seg = extractImportTargetStem(imp.specifier);
      if (seg) testImportStems.add(seg);
    }
  }
  return { testIds, testImportStems };
}

function isExecutableModuleUncovered({ repositoryRoot, rel, testIds, testImportStems, astOptions }) {
  const isAstAnalyzed = codeFilePattern.test(rel) || Boolean(astOptions.astAnalysis?.byPath?.has(rel));
  if (!isAstAnalyzed) return false;
  const abs = resolve(repositoryRoot, rel);
  if (!existsSync(abs)) return false;
  const runtimeExports = extractFileSymbols(rel, readFileSync(abs, 'utf8'), astOptions)
    .filter((s) => s.exported && s.kind !== 'INTERFACE' && s.kind !== 'TYPE_ALIAS')
    .map((s) => s.name);
  if (runtimeExports.length === 0) return false;
  const stem = basename(rel, extname(rel));
  return !testImportStems.has(stem) && !runtimeExports.some((name) => testIds.has(name));
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   changedProductFiles: string[],
 *   changedTestFiles: string[],
 *   normalizePath: (p: string) => string,
 *   astOptions?: { astAnalysis?: any, astAdapters?: any },
 * }} params
 */
function findUncoveredChangedModules({ repositoryRoot, changedProductFiles, changedTestFiles, normalizePath, astOptions = {} }) {
  if (changedProductFiles.length === 0 || changedTestFiles.length === 0) return [];
  const { testIds, testImportStems } = collectTestReferenceIndex(changedTestFiles, normalizePath, astOptions);
  return changedProductFiles.filter((rel) => isExecutableModuleUncovered({
    repositoryRoot, rel, testIds, testImportStems, astOptions,
  }));
}

function pushStageResult(results, { name, ok, failCode, summary, fixHint, details }) {
  results.push({ name, ok, code: ok ? 'PASS' : failCode, summary, fixHint, details });
}

function readBaseManifestAtRef(repositoryRoot, diffRef, relPath) {
  if (!diffRef) return { ok: true, text: null };
  const existsRes = runStep('git', ['-c', 'core.quotepath=false', 'cat-file', '-e', `${diffRef}:${relPath}`], repositoryRoot);
  if (!existsRes.ok) return { ok: true, text: null };
  const showRes = runStep('git', ['-c', 'core.quotepath=false', 'show', `${diffRef}:${relPath}`], repositoryRoot, { trimOutput: false });
  return showRes.ok ? { ok: true, text: showRes.output } : { ok: false, text: null };
}

function readCurrentManifestFile(repositoryRoot, relPath) {
  const res = readSafeUtf8Text(resolve(repositoryRoot, relPath), { repositoryRoot });
  if (res.status === 'MISSING') return { ok: true, text: null };
  if (res.status === 'OK') return { ok: true, text: res.text };
  return { ok: false, text: null };
}

function pushDependencyGuardStage({ repositoryRoot, scope, results }) {
  const archRules = loadArchitectureRulesOrNull(repositoryRoot) ?? [];
  const diffRef = scope.baseCommitSha ?? resolveGitHeadSha(repositoryRoot);
  const depCheck = checkDependencyFreeze({
    rules: archRules,
    changedFiles: scope.scopedChangedFiles,
    allowedOutsideFiles: scope.allowedOutsideFiles,
    readBaseFile: (relPath) => readBaseManifestAtRef(repositoryRoot, diffRef, relPath),
    readCurrentFile: (relPath) => readCurrentManifestFile(repositoryRoot, relPath),
  });
  if (!depCheck.applicable) return;
  pushStageResult(results, {
    name: 'dependency_guard',
    ok: depCheck.violations.length === 0,
    failCode: 'DEPENDENCY_FREEZE_VIOLATION',
    summary: depCheck.violations.length === 0
      ? 'limpo (nenhuma mudança de dependências sem exceção humana)'
      : `${depCheck.violations.length} violação(ões) de DEPENDENCY-FREEZE`,
    fixHint: depCheck.violations.length === 0
      ? null
      : 'Reverta a mudança de dependências ou peça ao humano para autorizá-la explicitamente (--allow-outside) e registrá-la como exceção.',
    details: depCheck.violations,
  });
}

/** @param {{ repositoryRoot: string, changedProductFiles: string[], protectedPaths: string[], baseCommitSha: string | null, headRef?: string | null, untrackedFiles?: Set<string>, results: any[] }} options */
function runDiffGuardOnTargets({
  repositoryRoot, changedProductFiles, protectedPaths, baseCommitSha, headRef = null, untrackedFiles = new Set(), results,
}) {
  let diffAddedByFile = null;
  let diffCollectError = null;
  const diffTargets = changedProductFiles.filter(
    (rel) => !isProtectedPath(rel, protectedPaths) && !isProductTestPath(rel) && existsSync(resolve(repositoryRoot, rel)),
  );
  if (diffTargets.length > 0) {
    const collected = collectAddedLinesByFile({ repositoryRoot, targets: diffTargets, baseCommitSha, headRef, untrackedFiles });
    diffAddedByFile = collected.addedByFile;
    diffCollectError = collected.ok ? null : (collected.error ?? null);
    const diffGuard = runDiffGuard({ repositoryRoot, addedByFile: diffAddedByFile, diffError: diffCollectError });
    pushStageResult(results, {
      name: 'diff_guard', ok: diffGuard.ok, failCode: 'DIFF_GUARD_VIOLATION',
      summary: diffGuard.ok ? 'limpo (sem supressões cegas no diff)' : `${diffGuard.violations.length} violação(ões) no diff`,
      fixHint: diffGuard.ok ? null : 'Remova supressões cegas (eslint-disable/@ts-ignore/# noqa/# type: ignore) das linhas adicionadas e corrija a causa raiz.',
      details: diffGuard.violations,
    });
  }
  return { diffAddedByFile, diffCollectError };
}

function runCiScopeAndDiffGuardStage({
  repositoryRoot, baseRef, warnOnly, receiptPath, effectiveRoots, protectedPaths, allowOutsidePaths, results, warnings,
}) {
  const ctx = loadCiDiffContext({ repositoryRoot, baseRef, warnOnly });
  if (!ctx.ok || !ctx.resolved) {
    pushStageResult(results, ctx.stage);
    return { failedFast: true, changedProductFiles: [], changedTestFiles: [], baseCommitSha: null, diffAddedByFile: null, diffCollectError: null, ci: ctx.ci };
  }
  const { resolved } = ctx;
  const violations = [];
  const normalizedOutside = new Set(allowOutsidePaths.map((raw) => normalizeRepoRelativePath(repositoryRoot, raw)).filter(Boolean));
  const classified = classifyChangedScopeEntries({
    repositoryRoot, changedEntries: ctx.changedEntries, sourceRoots: effectiveRoots,
    protectedPaths, normalizedOutside, authorizedPaths: [], allowActive: false, violations,
  });
  const scopeStage = buildCiScopeStage({ baseRef, changedProductCount: classified.changedProductFiles.length, violations, rootsLabel: sourceRootsLabel(effectiveRoots) });
  pushStageResult(results, scopeStage);
  pushDependencyGuardStage({
    repositoryRoot,
    scope: { baseCommitSha: resolved.mergeBaseSha, scopedChangedFiles: classified.scopedChangedFiles, allowedOutsideFiles: classified.allowedOutsideFiles },
    results,
  });
  const receiptState = evaluateCiReceipt({ repositoryRoot, receiptPath, headSha: resolved.headSha });
  if (receiptState.stage) pushStageResult(results, receiptState.stage);
  const { ci, warning } = buildCiMetaAndWarning({ baseRef, resolved, warnOnly, receiptState });
  warnings.push(warning);
  if (!scopeStage.ok) {
    warnings.push('Demais etapas (typecheck, lint, guardrails, testes) foram puladas por fail-fast devido à violação de fronteira.');
    return { failedFast: true, ...classified, baseCommitSha: resolved.mergeBaseSha, diffAddedByFile: null, diffCollectError: null, ci };
  }
  const diffGuard = runDiffGuardOnTargets({
    repositoryRoot, changedProductFiles: classified.changedProductFiles, protectedPaths,
    baseCommitSha: resolved.mergeBaseSha, headRef: resolved.headSha, results,
  });
  return { failedFast: false, ...classified, baseCommitSha: resolved.mergeBaseSha, headRef: resolved.headSha, ...diffGuard, ci };
}

function runScopeAndDiffGuardStage({ repositoryRoot, contractPath, effectiveRoots, protectedPaths, allowPaths, allowOutsidePaths, results, warnings }) {
  const scope = checkGitScope({
    repositoryRoot, contractPath, sourceRoots: effectiveRoots, protectedPaths, allowPaths, allowOutsidePaths,
  });
  warnings.push(...scope.warnings);
  if (!scope.skipped) {
    pushStageResult(results, {
      name: 'scope',
      ok: scope.ok,
      failCode: 'SCOPE_VIOLATION',
      summary: scope.ok
        ? `${scope.changedProductFiles.length} arquivo(s) de produto dentro da fronteira (${sourceRootsLabel(effectiveRoots)})`
        : `${scope.violations.length} violação(ões) de escopo/fronteira`,
      fixHint: scope.ok
        ? null
        : 'Reverta alterações fora da fronteira/contrato ou atualize ## Arquivos no contract.md e peça ao humano para re-selar.',
      details: scope.violations,
    });
    pushDependencyGuardStage({ repositoryRoot, scope, results });
    if (!scope.ok) {
      warnings.push('Demais etapas (typecheck, lint, guardrails, testes) foram puladas por fail-fast devido à violação de fronteira/escopo.');
      return {
        failedFast: true,
        changedProductFiles: scope.changedProductFiles,
        changedTestFiles: scope.changedTestFiles,
        baseCommitSha: scope.baseCommitSha ?? null,
        diffAddedByFile: null,
        diffCollectError: null,
      };
    }
  }

  const { diffAddedByFile, diffCollectError } = runDiffGuardOnTargets({
    repositoryRoot,
    changedProductFiles: scope.changedProductFiles,
    protectedPaths,
    baseCommitSha: scope.baseCommitSha,
    untrackedFiles: scope.untrackedFiles,
    results,
  });
  return {
    failedFast: false,
    changedProductFiles: scope.changedProductFiles,
    changedTestFiles: scope.changedTestFiles,
    baseCommitSha: scope.baseCommitSha ?? null,
    diffAddedByFile,
    diffCollectError,
  };
}

function collectProductCodeAndTests(repositoryRoot, existingRoots, protectedPaths) {
  const tsFiles = [];
  const lintableFiles = [];
  const productTests = [];
  for (const rootRel of existingRoots) {
    const absRoot = resolve(repositoryRoot, rootRel);
    const notProtected = (absPath) => !isProtectedPath(relative(repositoryRoot, absPath).replaceAll(sep, '/'), protectedPaths);
    collectFilesMatching(absRoot, (f) => notProtected(f) && /\.(?:ts|tsx|mts|cts)$/u.test(f) && !isProductTestPath(f), tsFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && codeFilePattern.test(f) && !isProductTestPath(f), lintableFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && isProductTestPath(f), productTests);
  }
  return { tsFiles, lintableFiles, productTests };
}

function resolveDefaultTscBin(projectDir, repositoryRoot) {
  const tscBin = resolve(projectDir, 'node_modules/.bin/tsc');
  if (existsSync(tscBin)) return tscBin;
  const rootTscBin = resolve(repositoryRoot, 'node_modules/.bin/tsc');
  if (existsSync(rootTscBin)) return rootTscBin;
  return packageBinCandidates('tsc').find(existsSync) ?? 'tsc';
}

function pushTypecheckResult(results, res) {
  pushStageResult(results, {
    name: 'typecheck',
    ok: res.ok,
    failCode: 'TYPECHECK_FAILED',
    summary: res.ok ? '0 erros de tipo' : 'erros de tipo',
    fixHint: res.ok ? null : `Corrija os erros de tipo reportados e revalide com ${aegisCommand} check.`,
    details: res.ok ? [] : compactErrorLines(res.output),
  });
}

function runTypecheckStage({ repositoryRoot, projectDir, projectConfig, tsFiles, results, warnings, nodeRuntime }) {
  if (projectConfig.typecheckCommand === null) return;
  if (Array.isArray(projectConfig.typecheckCommand)) {
    pushTypecheckResult(results, runStep(projectConfig.typecheckCommand[0], projectConfig.typecheckCommand.slice(1), projectDir, { nodeRuntime }));
    return;
  }
  if (tsFiles.length === 0) {
    warnings.push('typecheck não configurado: nenhum comando declarado e nenhum default aplicável (sem arquivos TS); declare typecheckCommand em .harness/config/project.json ou null para desabilitar explicitamente.');
    return;
  }
  const hasTsconfig = existsSync(resolve(projectDir, 'tsconfig.json'));
  const hasTsconfigApp = !hasTsconfig && existsSync(resolve(projectDir, 'tsconfig.app.json'));
  if (!hasTsconfig && !hasTsconfigApp) {
    pushStageResult(results, {
      name: 'typecheck',
      ok: false,
      failCode: 'TYPECHECK_CONFIG_MISSING',
      summary: 'tsconfig ausente',
      fixHint: 'Adicione tsconfig.json/tsconfig.app.json ou configure typecheckCommand em .harness/config/project.json.',
      details: ['Arquivos TypeScript encontrados, mas nem tsconfig.json nem tsconfig.app.json existem no projeto.'],
    });
    return;
  }
  const tscArgs = hasTsconfig ? ['--noEmit'] : ['-p', 'tsconfig.app.json', '--noEmit'];
  pushTypecheckResult(results, runStep(resolveDefaultTscBin(projectDir, repositoryRoot), tscArgs, projectDir, { nodeRuntime }));
}

function pushEslintResult(results, res) {
  pushStageResult(results, {
    name: 'eslint',
    ok: res.ok,
    failCode: 'LINT_FAILED',
    summary: res.ok ? 'limpo' : 'violações de lint',
    fixHint: res.ok ? null : `Corrija as violações de lint reportadas (sem eslint-disable cego) e revalide com ${aegisCommand} check.`,
    details: res.ok ? [] : compactErrorLines(res.output),
  });
}

function resolveDefaultEslintArgs(repositoryRoot, existingRoots) {
  const hasProjectConfig = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs']
    .some((name) => existsSync(resolve(repositoryRoot, name)));
  const packageConfig = hasProjectConfig ? null : resolveUniversalEslintConfigPath(repositoryRoot);
  return packageConfig ? ['--config', packageConfig, ...existingRoots] : existingRoots;
}

function runLintStage({ repositoryRoot, projectDir, projectConfig, existingRoots, lintableFiles, skipDiff, diffAddedByFile, diffCollectError, results, warnings, nodeRuntime }) {
  if (projectConfig.lintCommand === null) return;
  if (Array.isArray(projectConfig.lintCommand)) {
    pushEslintResult(results, runStep(projectConfig.lintCommand[0], projectConfig.lintCommand.slice(1), projectDir, { nodeRuntime }));
    if (skipDiff) return;
    const diffEslint = runDiffAwareUniversalEslint({
      repositoryRoot, projectDir, existingRoots, addedByFile: diffAddedByFile, diffError: diffCollectError, nodeRuntime,
    });
    if (diffEslint.skipped) return;
    if (Array.isArray(diffEslint.warnings) && diffEslint.warnings.length > 0) {
      warnings.push(...diffEslint.warnings.slice(0, 10));
    }
    pushStageResult(results, {
      name: 'eslint_diff',
      ok: diffEslint.ok,
      failCode: 'LINT_DIFF_FAILED',
      summary: diffEslint.ok ? 'limpo (regras universais no diff)' : `${diffEslint.violations.length} violação(ões) universal(is) no diff`,
      fixHint: diffEslint.ok ? null : `Corrija as regras universais do Aegis nas linhas adicionadas e revalide com ${aegisCommand} check.`,
      details: diffEslint.violations,
    });
    return;
  }
  if (lintableFiles.length > 0 && existingRoots.length > 0) {
    const res = runStep(resolveEslintCommand(repositoryRoot), resolveDefaultEslintArgs(repositoryRoot, existingRoots), repositoryRoot, {
      env: { AEGIS_SRC_DIRS: existingRoots.join(',') },
      nodeRuntime,
    });
    pushEslintResult(results, res);
    return;
  }
  warnings.push('lint não configurado: nenhum comando declarado e nenhum default aplicável (sem arquivos JS/TS); declare lintCommand em .harness/config/project.json ou null para desabilitar explicitamente.');
}

function runExtraAndStaticStages({ repositoryRoot, projectDir, projectConfig, existingRoots, protectedPaths, results, nodeRuntime }) {
  for (const extra of projectConfig.extraChecks) {
    const res = runStep(extra.command[0], extra.command.slice(1), projectDir, { nodeRuntime });
    pushStageResult(results, {
      name: extra.name,
      ok: res.ok,
      failCode: 'EXTRA_CHECK_FAILED',
      summary: res.ok ? 'limpo' : 'violação detectada',
      fixHint: res.ok ? null : `Corrija as violações reportadas pelo guardrail ${extra.name} e revalide com ${aegisCommand} check.`,
      details: res.ok ? [] : compactErrorLines(res.output),
    });
  }
  if (existingRoots.length === 0) return;
  const staticRes = runStaticChecks({ repositoryRoot, existingRoots, projectDir, protectedPaths });
  const okSummary = 'limpo (imports AST + segredos)';
  pushStageResult(results, {
    name: 'static_checks',
    ok: staticRes.ok,
    failCode: 'STATIC_CHECK_FAILED',
    summary: staticRes.ok ? okSummary : `${staticRes.violations.length} violação(ões) estática(s)`,
    fixHint: staticRes.ok ? null : 'Remova segredos hardcoded e corrija imports não declarados ou proibidos ([forbid-import]) em ARCHITECTURE.md, depois revalide.',
    details: staticRes.violations,
  });
}

function evaluateStructuredChangedTests({ structuredTests, changedTestRels, scenarios, scenarioIds, coverageFailures }) {
  const changedSet = new Set(changedTestRels);
  const executedFiles = new Set(structuredTests.map((e) => e.file));
  for (const relTest of changedTestRels) {
    if (!executedFiles.has(relTest)) {
      coverageFailures.push(`Arquivo de teste modificado não foi executado pelo runner (arquivo fantasma): ${relTest}`);
    }
  }
  const skipped = structuredTests.filter((e) => changedSet.has(e.file) && (e.status === 'skipped' || e.status === 'todo'));
  if (skipped.length > 0) {
    coverageFailures.push(`Casos skipped/todo proibidos nos testes modificados: ${skipped.map((e) => `${e.file} (${e.title}: ${e.status})`).join(', ')}`);
  }
  const passedChanged = structuredTests.filter((e) => changedSet.has(e.file) && e.status === 'passed');
  checkScenarioCoverage({ scenarios, scenarioIds, titles: passedChanged.map((e) => e.title), contextLabel: 'aprovados nos testes modificados', target: coverageFailures });
  return buildScenarioTrace(scenarioIds, passedChanged);
}

const contractRetirementPattern = /\bAposenta(?:r)?\s+AC-\d+(?:-\d+)?\s*[:—-]\s*\S/iu;

function readImportedSubmoduleText(repositoryRoot, diffRef, subAbs, subRel) {
  if (diffRef) return readBaseManifestAtRef(repositoryRoot, diffRef, subRel).text;
  const readRes = readSafeUtf8Text(subAbs, { repositoryRoot });
  return readRes.status === 'OK' ? readRes.text : null;
}

function resolveImportedSubmoduleTarget(absRoot, testDir, specifier) {
  if (!specifier.startsWith('./') || !codeFilePattern.test(specifier)) return null;
  const subAbs = resolve(testDir, specifier);
  const subRel = relative(absRoot, subAbs).replaceAll(sep, '/');
  if (!subRel || subRel === '..' || subRel.startsWith('../') || isAbsolute(subRel) || subRel.includes('\0') || isProductTestPath(subRel)) {
    return null;
  }
  return { subAbs, subRel };
}

function collectImportedTestSuiteCounts({ absTestPath, testRel, testText, repositoryRoot, diffRef, astOptions }) {
  const own = inspectTestFileAssertions(testRel, testText, astOptions);
  let testCaseCount = own.testCaseCount ?? 0;
  let validAssertionCount = own.validAssertionCount ?? 0;
  if (!codeFilePattern.test(testRel)) return { testCaseCount, validAssertionCount };
  const absRoot = resolve(repositoryRoot);
  const testDir = dirname(absTestPath);
  const seenSubRels = new Set();
  for (const imp of extractAstImports(testRel, testText)) {
    const target = resolveImportedSubmoduleTarget(absRoot, testDir, imp.specifier);
    if (!target || seenSubRels.has(target.subRel)) continue;
    seenSubRels.add(target.subRel);
    const subText = readImportedSubmoduleText(repositoryRoot, diffRef, target.subAbs, target.subRel);
    if (typeof subText !== 'string') continue;
    const subCounts = inspectTestFileAssertions(target.subRel, subText, astOptions);
    testCaseCount += subCounts.testCaseCount ?? 0;
    validAssertionCount += subCounts.validAssertionCount ?? 0;
  }
  return { testCaseCount, validAssertionCount };
}

function checkSingleTestFileRegression({
  repositoryRoot, diffRef, absTestPath, testRel, baseAstOptions, currentAstOptions,
}) {
  const repoRel = relative(repositoryRoot, absTestPath).replaceAll(sep, '/');
  const baseRead = readBaseManifestAtRef(repositoryRoot, diffRef, repoRel);
  if (!baseRead.ok || baseRead.text === null) return null;
  const currentText = readFileSync(absTestPath, 'utf8');
  const baseCounts = collectImportedTestSuiteCounts({
    absTestPath, testRel, testText: baseRead.text, repositoryRoot, diffRef, astOptions: baseAstOptions,
  });
  const currentCounts = collectImportedTestSuiteCounts({
    absTestPath, testRel, testText: currentText, repositoryRoot, diffRef: null, astOptions: currentAstOptions,
  });
  if (currentCounts.testCaseCount < baseCounts.testCaseCount || currentCounts.validAssertionCount < baseCounts.validAssertionCount) {
    return `Regressão de asserções/testes em ${testRel}: casos ${baseCounts.testCaseCount}->${currentCounts.testCaseCount}, asserções válidas ${baseCounts.validAssertionCount}->${currentCounts.validAssertionCount} (declare '- Aposenta AC-N: <motivo>' em ## Decisões se a remoção for intencional).`;
  }
  return null;
}

function detectTestAssertionRegressions({
  repositoryRoot, baseCommitSha, contractText, changedTestFiles, changedTestRels, astOptions,
}) {
  if (contractRetirementPattern.test(contractText)) return [];
  const diffRef = baseCommitSha ?? resolveGitHeadSha(repositoryRoot);
  if (!diffRef) return [];
  const failures = [];
  const baseAstOptions = { astAdapters: astOptions?.astAdapters, includeCounts: true };
  const currentAstOptions = { ...astOptions, includeCounts: true };
  for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
    const failure = checkSingleTestFileRegression({
      repositoryRoot,
      diffRef,
      absTestPath: changedTestFiles[idx],
      testRel: changedTestRels[idx],
      baseAstOptions,
      currentAstOptions,
    });
    if (failure) failures.push(failure);
  }
  return failures;
}

function evaluateContractTestCoverage({
  repositoryRoot, baseCommitSha, contractText, enforceContractTests, changedProductFiles, changedTestFiles,
  normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
}) {
  const scenarios = countContractScenarios(contractText);
  const scenarioIds = extractScenarioIds(contractText);
  if (!enforceContractTests) {
    checkScenarioCoverage({ scenarios, scenarioIds, titles: passedSuiteTitles, contextLabel: 'ativos', target: warnings, enforceDistinct: false });
    return [];
  }
  if (changedTestFiles.length === 0) {
    coverageFailures.push(`contract.md ativo com ${changedProductFiles.length} arquivo(s) de produto alterado(s), mas nenhum arquivo de teste (*.test.*/*.spec.*) foi adicionado ou modificado nesta alteração.`);
    return [];
  }
  const changedTestRels = changedTestFiles.map(normalizePath);
  for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
    coverageFailures.push(...inspectTestFileAssertions(changedTestRels[idx], readFileSync(changedTestFiles[idx], 'utf8'), astOptions).assertionViolations);
  }
  regressionFailures.push(...detectTestAssertionRegressions({
    repositoryRoot, baseCommitSha, contractText, changedTestFiles, changedTestRels, astOptions,
  }));
  const uncoveredModules = findUncoveredChangedModules({ repositoryRoot, changedProductFiles, changedTestFiles, normalizePath, astOptions });
  if (uncoveredModules.length > 0) {
    warnings.push(`Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: ${uncoveredModules.join(', ')}`);
  }
  if (structuredTests !== null) {
    return evaluateStructuredChangedTests({ structuredTests, changedTestRels, scenarios, scenarioIds, coverageFailures });
  } else if (direct) {
    if (res.ok) coverageFailures.push('Runner de testes não gerou relatório JSON estruturado em .harness/runtime/test-report.json.');
  } else {
    warnings.push('Runner customizado sem relatório JSON estruturado (configure testReportFile em .harness/config/project.json); aplicando fallback AST enxuto.');
    const entries = changedTestFiles.flatMap((f) => inspectTestFiles([f], normalizePath, astOptions).activeTestTitles.map((title) => ({ file: normalizePath(f), title })));
    checkScenarioCoverage({ scenarios, scenarioIds, titles: entries.map((e) => e.title), contextLabel: 'ativos nos testes modificados', target: coverageFailures });
    return res.ok ? buildScenarioTrace(scenarioIds, entries) : [];
  }
  return [];
}

function buildProductTestsResult({ res, coverageFailures, regressionFailures, productTestsCount, passedCount }) {
  const allFailures = [...regressionFailures, ...coverageFailures];
  const ok = res.ok && allFailures.length === 0;
  let code = 'TESTS_FAILED';
  let summary = 'falha nos testes de produto';
  /** @type {string | null} */
  let fixHint = `Corrija os testes ou código falhando até toda a suíte passar em ${aegisCommand} check.`;
  if (ok) {
    code = 'PASS';
    summary = `${productTestsCount} arquivo(s), ${passedCount} caso(s) PASS`;
    fixHint = null;
  } else if (res.ok && coverageFailures.length > 0) {
    code = 'TEST_COVERAGE_OR_INTEGRITY_FAILED';
    summary = 'cobertura/integridade de testes incompleta';
    fixHint = 'Remova .only/skip/testes ocos e garanta que todos os AC-* do contract.md passem nos testes modificados.';
  } else if (res.ok && regressionFailures.length > 0) {
    code = 'TEST_ASSERTION_REGRESSION';
    summary = 'regressão de asserções/casos de teste no diff';
    fixHint = 'Restaure os casos/asserções removidos nos testes modificados ou declare aposentadoria explícita (- Aposenta AC-N: <motivo>) em ## Decisões do contract.md.';
  }
  return {
    name: 'product_tests',
    ok,
    code,
    summary,
    fixHint,
    details: [...(res.ok ? [] : compactErrorLines(res.output, 20, { fromTail: true })), ...allFailures],
  };
}

function buildMissingProductTestsResult(changedProductCount, effectiveRoots) {
  return {
    name: 'product_tests',
    ok: false,
    code: 'TESTS_MISSING',
    summary: 'nenhum teste encontrado para o contrato',
    fixHint: `Adicione um arquivo *.test.* cobrindo os cenários AC-* do contract.md e rode ${aegisCommand} check.`,
    details: [`contract.md ativo com ${changedProductCount} arquivo(s) alterado(s) em produto, mas nenhum arquivo *.test.* foi encontrado em ${sourceRootsLabel(effectiveRoots)}.`],
  };
}

function collectSuiteOnlyViolations(productTests, normalizePath, astOptions = {}) {
  const onlyViolations = [];
  for (const absTestFile of productTests) {
    onlyViolations.push(...inspectTestFileAssertions(normalizePath(absTestFile), readFileSync(absTestFile, 'utf8'), astOptions).onlyViolations);
  }
  return onlyViolations;
}

function buildUnconfiguredTestRunnerResult(nonJsTests) {
  return {
    name: 'product_tests',
    ok: false,
    code: 'TESTS_RUNNER_NOT_CONFIGURED',
    summary: 'runner de testes não configurado para testes não-JS/TS',
    fixHint: `Configure testCommand em .harness/config/project.json (ex.: ["pytest"] ou ["uv", "run", "pytest"]) e revalide com ${aegisCommand} check.`,
    details: [`Testes fora de JS/TS detectados sem testCommand configurado em .harness/config/project.json: ${nonJsTests.slice(0, 5).join(', ')}`],
  };
}

function findUnconfiguredNonJsTests(projectConfig, productTests, normalizePath) {
  if (projectConfig.testCommand !== undefined) return [];
  return productTests.filter((f) => !codeFilePattern.test(f)).map(normalizePath);
}


function readPreviousTraceFiles(repositoryRoot) {
  const res = readSafeJson(resolve(repositoryRoot, '.harness/runtime/last-check.json'), { repositoryRoot });
  const trace = res.status === 'OK' ? res.value?.scenarioTrace : null;
  return Array.isArray(trace) ? trace.map((e) => e?.file).filter((f) => typeof f === 'string') : [];
}

/** Testes afetados pelo diff: modificados + trace AC anterior + referências ao stem dos módulos alterados. */
function selectTargetedTests({ repositoryRoot, productTests, changedProductFiles, changedTestFiles, normalizePath }) {
  const changedStems = new Set(changedProductFiles.map((rel) => basename(rel, extname(rel))));
  const wanted = new Set([...changedTestFiles.map(normalizePath), ...readPreviousTraceFiles(repositoryRoot)]);
  for (const absTest of productTests) {
    const rel = normalizePath(absTest);
    if (wanted.has(rel)) continue;
    const content = readFileSync(absTest, 'utf8');
    if ([...changedStems].some((stem) => stem && content.includes(stem))) wanted.add(rel);
  }
  const selected = productTests.filter((f) => wanted.has(normalizePath(f)));
  const skipped = productTests.filter((f) => !wanted.has(normalizePath(f)));
  return { selected, skipped };
}

function resolveEffectiveTests({ targeted, repositoryRoot, projectDir, projectConfig, productTests, changedProductFiles, changedTestFiles, warnings }) {
  if (!targeted) return { effectiveTests: productTests, selectedRelFiles: null };
  const normalizePath = createTestPathNormalizer(repositoryRoot, projectDir);
  const customRunner = Array.isArray(projectConfig.testCommand) && !detectDirectTestRunner(projectConfig.testCommand);
  if (customRunner) {
    warnings.push('--targeted não filtra runner customizado (testCommand sem vitest/jest/pytest detectável): suíte completa executada.');
    return { effectiveTests: productTests, selectedRelFiles: null };
  }
  const { selected, skipped } = selectTargetedTests({
    repositoryRoot, productTests, changedProductFiles, changedTestFiles, normalizePath,
  });
  if (selected.length === 0) {
    warnings.push('--targeted não identificou testes afetados pelo diff: suíte completa executada (sem falsa confiança).');
    return { effectiveTests: productTests, selectedRelFiles: null };
  }
  const realProjectDir = resolveRealPathOrAbs(projectDir);
  const toProjectRel = (absPath) => relative(realProjectDir, resolveRealPathOrAbs(absPath)).replaceAll(sep, '/');
  warnings.push(`--targeted: ${selected.length} arquivo(s) de teste executado(s); ${skipped.length} pulado(s)${skipped.length ? `: ${skipped.map(normalizePath).join(', ')}` : ''}. Rode o check completo antes de commitar.`);
  return { effectiveTests: selected, selectedRelFiles: selected.map(toProjectRel) };
}


function collectPassedTitles(structuredTests, effectiveTests, normalizePath, astOptions) {
  return structuredTests
    ? structuredTests.filter((t) => t.status === 'passed').map((t) => t.title)
    : inspectTestFiles(effectiveTests, normalizePath, astOptions).activeTestTitles;
}


function evaluateChangedTestsForMode({
  ci, contractActive, contractText, enforceContractTests, repositoryRoot, baseCommitSha,
  changedProductFiles, changedTestFiles, normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
}) {
  if (contractActive) {
    return evaluateContractTestCoverage({
      repositoryRoot, baseCommitSha, contractText, enforceContractTests, changedProductFiles, changedTestFiles,
      normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
    });
  }
  if (ci && changedTestFiles.length > 0) {
    const changedTestRels = changedTestFiles.map(normalizePath);
    for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
      coverageFailures.push(...inspectTestFileAssertions(changedTestRels[idx], readFileSync(changedTestFiles[idx], 'utf8'), astOptions).assertionViolations);
    }
    regressionFailures.push(...detectTestAssertionRegressions({
      repositoryRoot, baseCommitSha, contractText: '', changedTestFiles, changedTestRels, astOptions,
    }));
  }
  return [];
}

function resolveTestStageContract({ ci, repositoryRoot, contractPath, allowPaths, skipDiff, changedProductFiles, changedTestFiles, warnings }) {
  const contractRead = ci ? { status: 'MISSING', text: '' } : readSafeContractText(contractPath, { repositoryRoot });
  const contractActive = !ci && contractRead.status === 'OK' && allowPaths.length === 0;
  if (skipDiff && contractActive) warnings.push('--skip-diff ativo com contract.md presente: escopo git e obrigatoriedade de testes do contrato não foram cobrados.');
  return { contractText: contractRead.text, contractActive, enforceContractTests: contractActive && changedProductFiles.length + changedTestFiles.length > 0 };
}

function runProductTestsStage(params) {
  const {
    repositoryRoot, projectDir, projectConfig, effectiveRoots, baseCommitSha,
    changedProductFiles, changedTestFiles, productTests, results, warnings, nodeRuntime, targeted = false, ci = false,
  } = params;
  const { contractText, contractActive, enforceContractTests } = resolveTestStageContract(params);
  if (productTests.length === 0) {
    if (enforceContractTests) results.push(buildMissingProductTestsResult(changedProductFiles.length, effectiveRoots));
    return [];
  }
  if (projectConfig.testCommand === null) return [];
  const normalizePath = createTestPathNormalizer(repositoryRoot, projectDir);
  const nonJsTests = findUnconfiguredNonJsTests(projectConfig, productTests, normalizePath);
  if (nonJsTests.length > 0) { results.push(buildUnconfiguredTestRunnerResult(nonJsTests)); return []; }
  const { effectiveTests, selectedRelFiles } = resolveEffectiveTests({
    targeted, repositoryRoot, projectDir, projectConfig, productTests, changedProductFiles, changedTestFiles, warnings,
  });
  const reportSlot = createTestReportSlot(repositoryRoot, ci);
  try {
    const { res, reportPath, direct, staleReportWarning } = executeProductTests({ repositoryRoot, projectDir, projectConfig, productTests: effectiveTests, runtimeReportPath: reportSlot.reportPath, nodeRuntime, selectedRelFiles });
    if (staleReportWarning) warnings.push(staleReportWarning);
    const structuredTests = parseStructuredTestReportFile(reportPath, {
      repositoryRoot: ci ? null : repositoryRoot, normalizePath, resolveClassnameFile: createClassnameFileResolver(repositoryRoot, projectDir, normalizePath),
    });
    const astOptions = { astAnalysis: buildProductAstAnalysis({ repositoryRoot, productTests: effectiveTests, changedProductFiles, normalizePath, astAdapters: projectConfig.astAdapters }), astAdapters: projectConfig.astAdapters };
    const coverageFailures = collectSuiteOnlyViolations(effectiveTests, normalizePath, astOptions);
    /** @type {string[]} */
    const regressionFailures = [];
    const passedSuiteTitles = collectPassedTitles(structuredTests, effectiveTests, normalizePath, astOptions);
    const scenarioTrace = evaluateChangedTestsForMode({
      ci, contractActive, contractText, enforceContractTests, repositoryRoot, baseCommitSha,
      changedProductFiles, changedTestFiles, normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
    });
    results.push(buildProductTestsResult({ res, coverageFailures, regressionFailures, productTestsCount: effectiveTests.length, passedCount: passedSuiteTitles.length }));
    return scenarioTrace;
  } finally {
    reportSlot.cleanup();
  }
}

function resolveCheckScopeState(params) {
  if (params.ci) return runCiScopeAndDiffGuardStage(params);
  if (params.skipDiff) return { failedFast: false, changedProductFiles: [], changedTestFiles: [], baseCommitSha: null, diffAddedByFile: null, diffCollectError: null };
  return runScopeAndDiffGuardStage(params);
}

const defaultProductCheckOptions = {
  skipDiff: false, allowPaths: /** @type {string[]} */ ([]), allowOutsidePaths: /** @type {string[]} */ ([]),
  sourceRoots: /** @type {string[] | null} */ (null), targeted: false, ci: false,
  baseRef: /** @type {string | null} */ (null), warnOnly: false, receiptPath: /** @type {string | null} */ (null),
};

/**
 * Executa a verificação mecânica pós-implementação (0 tokens):
 * 1. Escopo git completo (fail-closed, bloqueia symlinks, fora da fronteira, testes alheios e contrato inválido)
 * 2. tsc --noEmit (se houver TS em raízes de produto)
 * 3. eslint sobre raízes de produto (inclui regras estruturais e DETERMINISTIC-TIME)
 * 4. static_checks (AST undeclared imports respeitando tsconfig paths + segredos hardcoded)
 * 5. Testes reais de produto (executa toda a suíte e exige cobertura AST + AC-* com word-boundary
 *    nos arquivos de teste adicionados/modificados nesta tarefa)
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   skipDiff?: boolean,
 *   allowPaths?: string[],
 *   allowOutsidePaths?: string[],
 *   sourceRoots?: string[] | null,
 *   targeted?: boolean,
 *   ci?: boolean,
 *   baseRef?: string | null,
 *   warnOnly?: boolean,
 *   receiptPath?: string | null,
 * }} options
 */
export function runProductCheck(options) {
  const {
    repositoryRoot, contractPath, skipDiff, allowPaths, allowOutsidePaths,
    sourceRoots, targeted, ci, baseRef, warnOnly, receiptPath,
  } = { ...defaultProductCheckOptions, ...options };
  const results = [];
  const warnings = [];
  const projectConfig = loadProjectConfig(repositoryRoot);
  const { protectedPaths } = projectConfig;
  const projectDir = projectConfig.projectRoot ? resolve(repositoryRoot, projectConfig.projectRoot) : repositoryRoot;
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const existingRoots = effectiveRoots.filter((r) => existsSync(resolve(repositoryRoot, r)));

  const scopeState = resolveCheckScopeState({
    ci, skipDiff, repositoryRoot, contractPath, baseRef, warnOnly, receiptPath, effectiveRoots, protectedPaths, allowPaths, allowOutsidePaths, results, warnings,
  });
  if (scopeState.failedFast) {
    return ci
      ? { ok: false, results, warnings, scenarioTrace: [], ci: scopeState.ci }
      : { ok: false, results, warnings, scenarioTrace: [] };
  }

  const { tsFiles, lintableFiles, productTests } = collectProductCodeAndTests(repositoryRoot, existingRoots, protectedPaths);
  const nodeRuntime = probeLocalNodeRuntime();
  runTypecheckStage({ repositoryRoot, projectDir, projectConfig, tsFiles, results, warnings, nodeRuntime });
  runLintStage({
    repositoryRoot, projectDir, projectConfig, existingRoots, lintableFiles, skipDiff,
    diffAddedByFile: scopeState.diffAddedByFile, diffCollectError: scopeState.diffCollectError, results, warnings, nodeRuntime,
  });
  runExtraAndStaticStages({ repositoryRoot, projectDir, projectConfig, existingRoots, protectedPaths, results, nodeRuntime });
  const apiStage = buildApiSurfaceStage({
    repositoryRoot, baseCommitSha: scopeState.baseCommitSha, headRef: scopeState.headRef ?? null,
    changedProductFiles: scopeState.changedProductFiles, contractPath, ci, allowPaths,
  });
  if (apiStage.stage) pushStageResult(results, apiStage.stage);
  if (apiStage.warning) warnings.push(apiStage.warning);
  const scenarioTrace = runProductTestsStage({
    repositoryRoot, projectDir, projectConfig, effectiveRoots, contractPath, skipDiff, allowPaths,
    baseCommitSha: scopeState.baseCommitSha,
    changedProductFiles: scopeState.changedProductFiles, changedTestFiles: scopeState.changedTestFiles, productTests, results, warnings, nodeRuntime, targeted, ci,
  });

  const baseReport = {
    ok: results.every((r) => r.ok), results, warnings, scenarioTrace, targeted,
    ...(apiStage.apiSurface.filesAnalyzed > 0 ? { apiSurface: apiStage.apiSurface } : {}),
  };
  return ci ? { ...baseReport, ci: scopeState.ci } : baseReport;
}

function sortAuditBuckets(buckets, keyName) {
  return buckets.sort((a, b) => b.errors - a.errors
    || b.warnings - a.warnings
    || compareCodeUnits(a[keyName], b[keyName]));
}

function bumpAuditCounter(map, key, isError) {
  const current = map.get(key) ?? { errors: 0, warnings: 0 };
  if (isError) current.errors += 1;
  else current.warnings += 1;
  map.set(key, current);
}

function buildAuditEslintResult(overrides) {
  return {
    status: 'skipped',
    reason: null,
    code: null,
    fixHint: null,
    filesAnalyzed: 0,
    errors: 0,
    warnings: 0,
    byRule: [],
    byFile: [],
    ...overrides,
  };
}

function classifyAuditEslintMessage(msg) {
  const isError = Boolean(msg?.fatal) || msg?.severity === 2;
  const isWarn = !isError && msg?.severity === 1;
  if (!isError && !isWarn) return null;
  const rawRule = typeof msg?.ruleId === 'string' ? msg.ruleId.trim() : '';
  return { isError, ruleId: rawRule || '<fatal>' };
}

function recordAuditFileMessages({ fileResult, rel, byRuleMap, byFileMap }) {
  let fileErrors = 0;
  let fileWarnings = 0;
  const messages = Array.isArray(fileResult?.messages) ? fileResult.messages : [];
  for (const msg of messages) {
    const classified = classifyAuditEslintMessage(msg);
    if (!classified) continue;
    bumpAuditCounter(byRuleMap, classified.ruleId, classified.isError);
    bumpAuditCounter(byFileMap, rel, classified.isError);
    if (classified.isError) fileErrors += 1;
    else fileWarnings += 1;
  }
  return { fileErrors, fileWarnings };
}

function collectAuditEslintFindings({ parsed, realRoot, existingRoots, protectedPaths }) {
  const seenFiles = new Set();
  const byRuleMap = new Map();
  const byFileMap = new Map();
  let errors = 0;
  let warnings = 0;

  for (const fileResult of Array.isArray(parsed) ? parsed : []) {
    const rawFile = fileResult?.filePath;
    if (typeof rawFile !== 'string' || !rawFile) continue;
    const abs = existsSync(rawFile) ? realpathSync(rawFile) : resolve(rawFile);
    const rel = relative(realRoot, abs).replaceAll(sep, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (!isEditableProductPath(rel, existingRoots, protectedPaths) || isProductTestPath(rel)) continue;
    seenFiles.add(rel);
    const counts = recordAuditFileMessages({ fileResult, rel, byRuleMap, byFileMap });
    errors += counts.fileErrors;
    warnings += counts.fileWarnings;
  }

  const byRule = sortAuditBuckets(
    [...byRuleMap.entries()].map(([ruleId, c]) => ({ ruleId, errors: c.errors, warnings: c.warnings })),
    'ruleId',
  );
  const byFile = sortAuditBuckets(
    [...byFileMap.entries()].map(([file, c]) => ({ file, errors: c.errors, warnings: c.warnings })),
    'file',
  );
  return { filesAnalyzed: seenFiles.size, errors, warnings, byRule, byFile };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   projectDir: string,
 *   existingRoots: string[],
 *   protectedPaths: string[],
 *   lintableFiles: string[],
 *   nodeRuntime: { preferredDir: string | null, major: number } | null,
 *   eslintCommand?: string | null,
 * }} options
 */
function runAuditUniversalEslint({ repositoryRoot, projectDir, existingRoots, protectedPaths, lintableFiles, nodeRuntime, eslintCommand = null }) {
  if (existingRoots.length === 0) return buildAuditEslintResult({ status: 'skipped', reason: 'no_existing_source_roots' });
  if (lintableFiles.length === 0) return buildAuditEslintResult({ status: 'skipped', reason: 'no_lintable_files' });
  const configPath = resolveUniversalEslintConfigPath(repositoryRoot);
  if (!configPath) return buildAuditEslintResult({ status: 'skipped', reason: 'no_universal_eslint_config' });

  const realRoot = resolveRealPathOrAbs(repositoryRoot);
  const realProjectDir = resolveRealPathOrAbs(projectDir);
  const command = eslintCommand ?? resolveEslintCommand(realRoot);
  const res = spawnSync(command, ['--config', configPath, '--format', 'json', ...existingRoots], {
    cwd: realRoot,
    encoding: 'utf8',
    timeout: stepTimeoutMs,
    maxBuffer: stepMaxBufferBytes,
    env: buildChildNodeEnv({
      AEGIS_SRC_DIRS: existingRoots.join(','),
      AEGIS_ESLINT_INCLUDE_DELEGATED: '1',
      AEGIS_TSCONFIG_PATH: resolveProjectTsconfigPath(realProjectDir),
    }, { nodeRuntime }),
  });
  const parsedOutput = parseUniversalEslintOutput(res);
  if (parsedOutput.error) {
    return buildAuditEslintResult({
      status: 'degraded',
      code: 'AUDIT_ESLINT_UNAVAILABLE',
      reason: parsedOutput.error.replace(/^eslint_diff:\s*/u, ''),
      fixHint: `Verifique a instalação do ESLint/node_modules e o tsconfig.json, depois reexecute ${aegisCommand} status --audit.`,
    });
  }
  const findings = collectAuditEslintFindings({ parsed: parsedOutput.parsed, realRoot, existingRoots, protectedPaths });
  return buildAuditEslintResult({ status: 'ok', ...findings });
}

/**
 * Executa auditoria somente-leitura do repositório (não bloqueia gates nem modifica arquivos):
 *  - static_checks (imports AST não declarados + segredos hardcoded)
 *  - ESLint universal agrupado determinísticamente por regra e por arquivo
 * @param {{
 *   repositoryRoot: string,
 *   sourceRoots?: string[] | null,
 *   nodeRuntime?: { preferredDir: string | null, major: number } | null,
 *   eslintCommand?: string | null,
 * }} options
 */
export function runProjectAudit({
  repositoryRoot,
  sourceRoots = null,
  nodeRuntime = null,
  eslintCommand = null,
}) {
  const projectConfig = loadProjectConfig(repositoryRoot);
  const { protectedPaths } = projectConfig;
  const projectDir = projectConfig.projectRoot ? resolve(repositoryRoot, projectConfig.projectRoot) : repositoryRoot;
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const existingRoots = effectiveRoots.filter((r) => existsSync(resolve(repositoryRoot, r)));
  const staticRes = existingRoots.length > 0
    ? runStaticChecks({ repositoryRoot, existingRoots, projectDir, protectedPaths })
    : { ok: true, violations: [] };
  const { lintableFiles } = collectProductCodeAndTests(repositoryRoot, existingRoots, protectedPaths);
  const effectiveNodeRuntime = nodeRuntime ?? probeLocalNodeRuntime();
  const eslint = runAuditUniversalEslint({
    repositoryRoot, projectDir, existingRoots, protectedPaths, lintableFiles, nodeRuntime: effectiveNodeRuntime, eslintCommand,
  });

  return {
    sourceRoots: existingRoots,
    summary: {
      filesAnalyzed: eslint.filesAnalyzed,
      errors: eslint.errors,
      warnings: eslint.warnings,
      staticViolations: staticRes.violations.length,
    },
    staticChecks: {
      ok: staticRes.ok,
      violations: staticRes.violations,
    },
    eslint,
  };
}

export { collectReviewDeltaPacket } from './review_delta.mjs';
export {
  clearCheckPassStamp,
  computeCheckStateFingerprint,
  formatCheckReport,
  formatProjectAuditSummary,
  hasFreshCheckPassStamp,
  readFreshScenarioTrace,
  verifyStagedCheckPass,
  writeCheckPassStamp,
} from './check_stamp.mjs';
