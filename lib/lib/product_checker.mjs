import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildApiSurfaceStage } from './api_surface.mjs';
import { analyzeFilesWithAstAdapters, isReservedJsTsExtension } from './ast_adapters.mjs';
import { loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { compareCodeUnits, isPlainObject } from './canonical_json.mjs';
import { buildCiMetaAndWarning, buildCiScopeStage, createTestReportSlot, evaluateCiReceipt, loadCiDiffContext } from './check_report.mjs';
import { checkDependencyFreeze } from './dependency_guard.mjs';
import { contractTextFields, evaluateTierSDiffBudget } from './contract_json.mjs';
import {
  readSafeContract,
  resolveGitHeadSha,
  scenarioIdsFromData,
} from './contract_verifier.mjs';
import { collectAddedLinesByFile, runDiffGuard } from './diff_guard.mjs';
import { collectCheckTreeShas } from './git_tree.mjs';
import {
  collectReviewDeltaPacket,
  isHarnessRuntimePath,
  parseGitPorcelainZ,
  runGitStatusPorcelain,
} from './review_delta.mjs';
import {
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
} from './safe_fs.mjs';
import { checkGitScope, classifyChangedScopeEntries } from './scope_guard.mjs';
import { buildScenarioTrace, checkScenarioCoverage } from './scenario_trace.mjs';
import { codeFilePattern, collectFilesMatching, runStaticChecks } from './static_checks.mjs';
import { parseStructuredTestReportFile } from './test_report_parser.mjs';
import { buildSanitizedEnv, buildSanitizedGitEnv, sanitizePathEnv } from './subprocess_env.mjs';
import {
  isEditableProductPath,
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
  inspectTestFileAssertions,
} from './workspace_skeleton.mjs';
import { aegisCommand } from './command_name.mjs';

const stepTimeoutMs = 60_000;
export const testStepTimeoutMs = 600_000;
const stepMaxBufferBytes = 10 * 1024 * 1024;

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

function isValidEslintMessage(msg) {
  return isPlainObject(msg)
    && (msg['severity'] === 1 || msg['severity'] === 2)
    && typeof msg['message'] === 'string'
    && (msg['ruleId'] === undefined || msg['ruleId'] === null || typeof msg['ruleId'] === 'string')
    && (msg['line'] === undefined || msg['line'] === null
      || (Number.isInteger(msg['line']) && /** @type {number} */ (msg['line']) >= 1));
}

function isValidEslintEntry(entry) {
  return isPlainObject(entry)
    && typeof entry['filePath'] === 'string' && entry['filePath'].length > 0
    && Array.isArray(entry['messages'])
    && entry['messages'].every(isValidEslintMessage);
}

// A9: só status 0 (limpo) ou 1 (achados) com JSON não-vazio, array não-vazio
// e entradas no formato do ESLint são aceitos; qualquer outra coisa é falha
// de execução/saída, nunca "sem achados".
function parseUniversalEslintOutput(res) {
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    const errText = [res.stderr, res.error?.message].filter((s) => typeof s === 'string' && s.trim()).join(' ').trim();
    return { ok: false, error: `eslint_diff: falha ao executar ESLint universal (${errText || `exit ${res.status}`})`, parsed: null };
  }
  const invalidOutput = () => {
    const errText = [res.stderr, res.stdout].filter((s) => typeof s === 'string' && s.trim()).join(' ').slice(0, 240);
    return { ok: false, error: `eslint_diff: saída JSON inválida do ESLint universal (${errText})`, parsed: null };
  };
  if (typeof res.stdout !== 'string' || res.stdout.trim().length === 0) return invalidOutput();
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return invalidOutput();
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isValidEslintEntry)) return invalidOutput();
  return { ok: true, error: null, parsed };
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

function spawnUniversalEslint({ command, configPath, targets, realRoot, realProjectDir, existingRoots, nodeRuntime }) {
  return spawnSync(command, ['--config', configPath, '--format', 'json', ...targets], {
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
  const res = spawnUniversalEslint({ command: resolveEslintCommand(realRoot), configPath, targets, realRoot, realProjectDir, existingRoots, nodeRuntime });
  const parsedOutput = parseUniversalEslintOutput(res);
  if (parsedOutput.error) return { skipped: false, ok: false, violations: [parsedOutput.error] };
  const { violations, lintWarnings } = collectUniversalEslintFindings({ parsed: parsedOutput.parsed, realRoot, addedByFile });
  return { skipped: false, ok: violations.length === 0, violations, warnings: lintWarnings };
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
        : 'Reverta alterações fora da fronteira/contrato ou atualize authorizedFiles no decision JSON e peça ao humano para re-selar.',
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
  const pyFiles = [];
  const lintableFiles = [];
  const productTests = [];
  for (const rootRel of existingRoots) {
    const absRoot = resolve(repositoryRoot, rootRel);
    const notProtected = (absPath) => !isProtectedPath(relative(repositoryRoot, absPath).replaceAll(sep, '/'), protectedPaths);
    collectFilesMatching(absRoot, (f) => notProtected(f) && /\.(?:ts|tsx|mts|cts)$/u.test(f) && !isProductTestPath(f), tsFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && /\.(?:py|pyi)$/u.test(f) && !isProductTestPath(f), pyFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && codeFilePattern.test(f) && !isProductTestPath(f), lintableFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && isProductTestPath(f), productTests);
  }
  return { tsFiles, pyFiles, lintableFiles, productTests };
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

function runPythonTypecheckStage({ repositoryRoot, projectDir, pyFiles, results, warnings, nodeRuntime }) {
  if (!pyFiles || pyFiles.length === 0) return;
  const detected = detectPythonTypechecker(projectDir);
  if (!detected) {
    warnings.push('typecheck Python não configurado: arquivos .py sem pyrightconfig.json/[tool.pyright] nem mypy.ini/[tool.mypy]; declare typecheckCommand em .harness/config/project.json ou null para desabilitar explicitamente.');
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

function runTypecheckStage({ repositoryRoot, projectDir, projectConfig, tsFiles, pyFiles, results, warnings, nodeRuntime }) {
  if (projectConfig.typecheckCommand === null) return;
  if (Array.isArray(projectConfig.typecheckCommand)) {
    pushTypecheckResult(results, runStep(projectConfig.typecheckCommand[0], projectConfig.typecheckCommand.slice(1), projectDir, { nodeRuntime }));
    return;
  }
  if (tsFiles.length === 0) {
    if (!pyFiles || pyFiles.length === 0) {
      warnings.push('typecheck não configurado: nenhum comando declarado e nenhum default aplicável (sem arquivos TS); declare typecheckCommand em .harness/config/project.json ou null para desabilitar explicitamente.');
      return;
    }
    runPythonTypecheckStage({ repositoryRoot, projectDir, pyFiles, results, warnings, nodeRuntime });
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
  runPythonTypecheckStage({ repositoryRoot, projectDir, pyFiles, results, warnings, nodeRuntime });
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


function runPythonRulesStage({ repositoryRoot, changedProductFiles, results }) {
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

function evaluateStructuredChangedTests({ structuredTests, changedTestRels, contractData, scenarios, scenarioIds, coverageFailures }) {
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
  checkScenarioCoverage({ contractData, scenarios, scenarioIds, entries: passedChanged, contextLabel: 'aprovados nos testes modificados', target: coverageFailures });
  return buildScenarioTrace({ contractData, scenarioIds, entries: passedChanged });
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
    return `Regressão de asserções/testes em ${testRel}: casos ${baseCounts.testCaseCount}->${currentCounts.testCaseCount}, asserções válidas ${baseCounts.validAssertionCount}->${currentCounts.validAssertionCount} (declare 'Aposenta AC-N: <motivo>' em decisions se a remoção for intencional).`;
  }
  return null;
}

function detectTestAssertionRegressions({
  repositoryRoot, baseCommitSha, contractData, changedTestFiles, changedTestRels, astOptions,
}) {
  if (contractTextFields(contractData).some(({ text }) => contractRetirementPattern.test(text))) return [];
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
  repositoryRoot, baseCommitSha, contractData, enforceContractTests, changedProductFiles, changedTestFiles,
  normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
}) {
  const scenarios = Array.isArray(contractData?.scenarios) ? contractData.scenarios.length : 0;
  const scenarioIds = scenarioIdsFromData(contractData);
  if (!enforceContractTests) {
    checkScenarioCoverage({ contractData, scenarios, scenarioIds, titles: passedSuiteTitles, contextLabel: 'ativos', target: warnings, enforceDistinct: false });
    return [];
  }
  if (changedTestFiles.length === 0) {
    coverageFailures.push(`contrato ativo com ${changedProductFiles.length} arquivo(s) de produto alterado(s), mas nenhum arquivo de teste (*.test.*/*.spec.*) foi adicionado ou modificado nesta alteração.`);
    return [];
  }
  const changedTestRels = changedTestFiles.map(normalizePath);
  for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
    coverageFailures.push(...inspectTestFileAssertions(changedTestRels[idx], readFileSync(changedTestFiles[idx], 'utf8'), astOptions).assertionViolations);
  }
  regressionFailures.push(...detectTestAssertionRegressions({
    repositoryRoot, baseCommitSha, contractData, changedTestFiles, changedTestRels, astOptions,
  }));
  const uncoveredModules = findUncoveredChangedModules({ repositoryRoot, changedProductFiles, changedTestFiles, normalizePath, astOptions });
  if (uncoveredModules.length > 0) {
    warnings.push(`Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: ${uncoveredModules.join(', ')}`);
  }
  if (structuredTests !== null) {
    return evaluateStructuredChangedTests({ structuredTests, changedTestRels, contractData, scenarios, scenarioIds, coverageFailures });
  } else if (direct) {
    if (res.ok) coverageFailures.push('Runner de testes não gerou relatório JSON estruturado em .harness/runtime/test-report.json.');
  } else {
    warnings.push('Runner customizado sem relatório JSON estruturado (configure testReportFile em .harness/config/project.json); aplicando fallback AST enxuto.');
    const entries = changedTestFiles.flatMap((f) => inspectTestFiles([f], normalizePath, astOptions).activeTestTitles.map((title) => ({ file: normalizePath(f), title })));
    checkScenarioCoverage({ contractData, scenarios, scenarioIds, entries, contextLabel: 'ativos nos testes modificados', target: coverageFailures });
    return res.ok ? buildScenarioTrace({ contractData, scenarioIds, entries }) : [];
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
    fixHint = 'Remova .only/skip/testes ocos e garanta que todos os AC-* do contrato passem nos testes modificados.';
  } else if (res.ok && regressionFailures.length > 0) {
    code = 'TEST_ASSERTION_REGRESSION';
    summary = 'regressão de asserções/casos de teste no diff';
    fixHint = 'Restaure os casos/asserções removidos nos testes modificados ou declare aposentadoria explícita (Aposenta AC-N: <motivo>) em decisions do contrato.';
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
    fixHint: `Adicione um arquivo *.test.* cobrindo os cenários AC-* do contrato e rode ${aegisCommand} check.`,
    details: [`contrato ativo com ${changedProductCount} arquivo(s) alterado(s) em produto, mas nenhum arquivo *.test.* foi encontrado em ${sourceRootsLabel(effectiveRoots)}.`],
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
  ci, contractActive, contractData, enforceContractTests, repositoryRoot, baseCommitSha,
  changedProductFiles, changedTestFiles, normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
}) {
  if (contractActive) {
    return evaluateContractTestCoverage({
      repositoryRoot, baseCommitSha, contractData, enforceContractTests, changedProductFiles, changedTestFiles,
      normalizePath, astOptions, structuredTests, direct, res, passedSuiteTitles, coverageFailures, regressionFailures, warnings,
    });
  }
  if (ci && changedTestFiles.length > 0) {
    const changedTestRels = changedTestFiles.map(normalizePath);
    for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
      coverageFailures.push(...inspectTestFileAssertions(changedTestRels[idx], readFileSync(changedTestFiles[idx], 'utf8'), astOptions).assertionViolations);
    }
    regressionFailures.push(...detectTestAssertionRegressions({
      repositoryRoot, baseCommitSha, contractData: '', changedTestFiles, changedTestRels, astOptions,
    }));
  }
  return [];
}

const tierSDocsPathPattern = /\.(?:md|mdx|txt|rst)$/iu;

// Tier S só-docs: sem código alterado não há comportamento executável para
// rastrear AC->teste; a suíte continua rodando (regressão) e a dispensa é
// avisada, nunca silenciosa. Qualquer arquivo de código/teste no diff
// restaura a cobrança integral.
function isTierSDocsOnly(contractData, changedProductFiles, changedTestFiles) {
  if (contractData?.tier !== 'S' || changedTestFiles.length > 0) return false;
  const authorizedPath = String(contractData.authorizedFiles?.[0]?.path ?? '');
  return tierSDocsPathPattern.test(authorizedPath)
    && changedProductFiles.every((relPath) => tierSDocsPathPattern.test(relPath));
}

function resolveTestStageContract({ ci, repositoryRoot, contractPath, allowPaths, skipDiff, changedProductFiles, changedTestFiles, warnings }) {
  const contractRead = ci ? { status: 'MISSING', data: null } : readSafeContract(contractPath, { repositoryRoot });
  const contractActive = !ci && contractRead.status === 'OK' && allowPaths.length === 0;
  if (skipDiff && contractActive) warnings.push('--skip-diff ativo com contrato presente: escopo git e obrigatoriedade de testes do contrato não foram cobrados.');
  const docsOnly = contractActive && isTierSDocsOnly(contractRead.data, changedProductFiles, changedTestFiles);
  if (docsOnly) warnings.push('Tier S só-docs: rastreabilidade AC->teste dispensada (sem código alterado); suíte de regressão executada integralmente.');
  return {
    contractData: contractRead.data,
    contractActive,
    enforceContractTests: contractActive && !docsOnly && changedProductFiles.length + changedTestFiles.length > 0,
  };
}

function runProductTestsStage(params) {
  const {
    repositoryRoot, projectDir, projectConfig, effectiveRoots, baseCommitSha,
    changedProductFiles, changedTestFiles, productTests, results, warnings, nodeRuntime, targeted = false, ci = false,
  } = params;
  const { contractData, contractActive, enforceContractTests } = resolveTestStageContract(params);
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
    if (Array.isArray(structuredTests) && structuredTests.length === 0) {
      // Relatório estruturado vazio é falha de cobertura, nunca fallback AST.
      coverageFailures.push('Relatório estruturado de testes contém zero casos executados; nenhum caso foi comprovado pelo runner.');
    }
    /** @type {string[]} */
    const regressionFailures = [];
    const passedSuiteTitles = collectPassedTitles(structuredTests, effectiveTests, normalizePath, astOptions);
    const scenarioTrace = evaluateChangedTestsForMode({
      ci, contractActive, contractData, enforceContractTests, repositoryRoot, baseCommitSha,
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

function isStrictCheckOptions({ ci, warnOnly, skipDiff, targeted, allowPaths, allowOutsidePaths }) {
  return !ci && !warnOnly && !skipDiff && !targeted && allowPaths.length === 0 && allowOutsidePaths.length === 0;
}

function captureCheckTreeState(repositoryRoot) {
  const state = collectCheckTreeShas({ repositoryRoot });
  return state.ok ? state : null;
}

function describeTreeState(state) { return state ? `${state.treeSha}/${state.stagedTreeSha}` : 'indisponível'; }

function pushTreeStateFailure(results, code, initialState, finalState) {
  results.push({
    name: 'check_state',
    ok: false,
    code,
    summary: code === 'CHECK_STATE_CHANGED' ? 'worktree/index mudou durante o check' : 'treeSha indisponível para o estado verificado',
    fixHint: `Mantenha o worktree estável e reexecute ${aegisCommand} check.`,
    details: [
      `treeSha/stagedTreeSha inicial: ${describeTreeState(initialState)}`,
      `treeSha/stagedTreeSha final: ${describeTreeState(finalState)}`,
    ],
  });
}

function finalizeCheckTreeBracket({ repositoryRoot, initialState, results }) {
  const finalState = captureCheckTreeState(repositoryRoot);
  if (!finalState) {
    pushTreeStateFailure(results, 'CHECK_STATE_UNVERIFIED', initialState, null);
    return null;
  }
  if (!initialState) {
    pushTreeStateFailure(results, 'CHECK_STATE_UNVERIFIED', null, finalState);
    return null;
  }
  const matches = initialState.treeSha === finalState.treeSha
    && initialState.stagedTreeSha === finalState.stagedTreeSha;
  if (!matches) {
    pushTreeStateFailure(results, 'CHECK_STATE_CHANGED', initialState, finalState);
    return null;
  }
  return { treeSha: finalState.treeSha, stagedTreeSha: finalState.stagedTreeSha };
}

const defaultProductCheckOptions = {
  skipDiff: false, allowPaths: /** @type {string[]} */ ([]), allowOutsidePaths: /** @type {string[]} */ ([]),
  sourceRoots: /** @type {string[] | null} */ (null), targeted: false, ci: false,
  baseRef: /** @type {string | null} */ (null), warnOnly: false, receiptPath: /** @type {string | null} */ (null),
};

function readTierSAuthorizedPath(repositoryRoot, contractPath) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || contractRead.data?.tier !== 'S') return null;
  const authorizedPath = String(contractRead.data.authorizedFiles?.[0]?.path ?? '')
    .replace(/^\.\//u, '').replaceAll('\\', '/');
  return authorizedPath || null;
}

/**
 * Tier S no check: orçamento de diff do único arquivo autorizado. Estourar
 * o teto (ou delta indisponível/binário) não rebaixa em silêncio — bloqueia
 * até o autor migrar para a cerimônia padrão e o humano re-selar. CI,
 * --skip-diff e --allow mantêm a semântica já existente dessas vias.
 */
function runTierSDiffBudgetStage({ repositoryRoot, contractPath, ci, skipDiff, allowPaths, baseCommitSha, changedFiles, results }) {
  if (ci || skipDiff || allowPaths.length > 0) return;
  const authorizedPath = readTierSAuthorizedPath(repositoryRoot, contractPath);
  if (!authorizedPath) return;
  const packet = collectReviewDeltaPacket({ repositoryRoot, baseCommitSha });
  const fileChanged = changedFiles.includes(authorizedPath)
    || Boolean(packet.available && packet.changedFiles.some((item) => item.path === authorizedPath));
  const budget = evaluateTierSDiffBudget(packet, authorizedPath, fileChanged);
  if (budget.ok) return;
  pushStageResult(results, {
    name: 'tier_s',
    ok: false,
    failCode: 'TIER_S_DIFF_BUDGET_EXCEEDED',
    summary: `Tier S excedido em ${authorizedPath}: ${budget.reason}`,
    fixHint: 'Reduza a alteração ao teto Tier S ou remova tier:"S", complete a cerimônia padrão (2 cenários) e peça ao humano para re-selar.',
    details: [`${authorizedPath}: ${budget.changedLines ?? 'desconhecido'} linha(s) alterada(s), teto ${budget.maxChangedLines}`],
  });
}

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

  const strictCheck = isStrictCheckOptions({ ci, warnOnly, skipDiff, targeted, allowPaths, allowOutsidePaths });
  const initialTreeState = strictCheck ? captureCheckTreeState(repositoryRoot) : null;
  const { tsFiles, pyFiles, lintableFiles, productTests } = collectProductCodeAndTests(repositoryRoot, existingRoots, protectedPaths);
  const nodeRuntime = probeLocalNodeRuntime();
  runTypecheckStage({ repositoryRoot, projectDir, projectConfig, tsFiles, pyFiles, results, warnings, nodeRuntime });
  runLintStage({
    repositoryRoot, projectDir, projectConfig, existingRoots, lintableFiles, skipDiff,
    diffAddedByFile: scopeState.diffAddedByFile, diffCollectError: scopeState.diffCollectError, results, warnings, nodeRuntime,
  });
  runExtraAndStaticStages({ repositoryRoot, projectDir, projectConfig, existingRoots, protectedPaths, results, nodeRuntime });
  runPythonRulesStage({ repositoryRoot, changedProductFiles: scopeState.changedProductFiles, results });
  const apiStage = buildApiSurfaceStage({
    repositoryRoot, baseCommitSha: scopeState.baseCommitSha, headRef: scopeState.headRef ?? null,
    changedProductFiles: scopeState.changedProductFiles, contractPath, ci, allowPaths,
  });
  if (apiStage.stage) pushStageResult(results, apiStage.stage);
  if (apiStage.warning) warnings.push(apiStage.warning);
  runTierSDiffBudgetStage({
    repositoryRoot, contractPath, ci, skipDiff, allowPaths,
    baseCommitSha: scopeState.baseCommitSha,
    changedFiles: [...scopeState.changedProductFiles, ...scopeState.changedTestFiles],
    results,
  });
  const scenarioTrace = runProductTestsStage({
    repositoryRoot, projectDir, projectConfig, effectiveRoots, contractPath, skipDiff, allowPaths,
    baseCommitSha: scopeState.baseCommitSha,
    changedProductFiles: scopeState.changedProductFiles, changedTestFiles: scopeState.changedTestFiles, productTests, results, warnings, nodeRuntime, targeted, ci,
  });

  const treeBracket = strictCheck
    ? finalizeCheckTreeBracket({ repositoryRoot, initialState: initialTreeState, results })
    : null;
  const baseReport = {
    ok: results.every((r) => r.ok), results, warnings, scenarioTrace, targeted,
    ...(treeBracket ?? {}),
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
  const res = spawnUniversalEslint({ command, configPath, targets: existingRoots, realRoot, realProjectDir, existingRoots, nodeRuntime });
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
  evaluateFreshCheckPassStamp,
  formatCheckReport,
  formatProjectAuditSummary,
  hasFreshCheckPassStamp,
  readFreshScenarioTrace,
  verifyStagedCheckPass,
  writeCheckPassStamp,
} from './check_stamp.mjs';
