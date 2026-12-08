import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalDigest, escapeRegex, sha256 } from './canonical_json.mjs';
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
  hasSymlinkComponent,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  normalizeRepoRelativePath,
} from './path_guard.mjs';
import { loadProjectConfig, resolveSourceRoots, writeFileAtomic } from './workspace_observer.mjs';
import {
  extractActiveTestCases,
  extractAstIdentifierLines,
  extractAstImports,
  extractFileSymbols,
  extractJsTsComments,
  inspectTestFileAssertions,
  loadTsconfigPathAliases,
} from './workspace_skeleton.mjs';

const stepTimeoutMs = 60_000;
const testStepTimeoutMs = 180_000;
const stepMaxBufferBytes = 10 * 1024 * 1024;
const maxSecretScanBytes = 512 * 1024;
const codeFilePattern = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
const skippedSecretFilenames = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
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
  return new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(id)}(?![A-Za-z0-9-])`, 'u').test(title);
}

let cachedNodeProbe = null;

/**
 * @param {Record<string, string | undefined> | null} [overrides]
 */
function buildChildNodeEnv(overrides = null) {
  const env = overrides ? { ...process.env, ...overrides } : { ...process.env };
  const rawPath = env['PATH'] || '';
  if (!cachedNodeProbe || cachedNodeProbe.rawPath !== rawPath) {
    let major = Number.parseInt(process.versions.node, 10);
    let preferredDir = null;
    if (major < 22) {
      const bin = process.platform === 'win32' ? 'node.exe' : 'node';
      const dirs = rawPath.split(delimiter).filter(Boolean);
      const curDir = dirname(process.execPath);
      for (const dir of dirs) {
        if (dir === curDir) continue;
        const candidate = resolve(dir, bin);
        if (!existsSync(candidate)) continue;
        try {
          const altMajor = Number.parseInt(execFileSync(candidate, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 5_000 }), 10);
          if (altMajor >= 22) {
            preferredDir = dir;
            major = altMajor;
            break;
          }
        } catch { /* ignora candidato quebrado */ }
      }
    }
    cachedNodeProbe = { rawPath, preferredDir, major };
  }
  if (cachedNodeProbe.preferredDir) {
    const curDir = dirname(process.execPath);
    const dirs = rawPath.split(delimiter).filter(Boolean);
    env['PATH'] = [cachedNodeProbe.preferredDir, ...dirs.filter((d) => d !== cachedNodeProbe.preferredDir && d !== curDir)].join(delimiter);
  }
  const curNodeOpts = env['NODE_OPTIONS'] || '';
  if (cachedNodeProbe.major >= 25 && !curNodeOpts.includes('webstorage')) {
    env['NODE_OPTIONS'] = `${curNodeOpts ? `${curNodeOpts} ` : ''}--no-experimental-webstorage`;
  }
  return env;
}

export function describeLocalNodeRuntime() {
  buildChildNodeEnv();
  const preferredDir = cachedNodeProbe?.preferredDir ?? null;
  const major = cachedNodeProbe?.major ?? Number.parseInt(process.versions.node, 10);
  const envPrefix = [
    preferredDir ? `PATH="${preferredDir}:$PATH"` : null,
    major >= 25 ? 'NODE_OPTIONS="--no-experimental-webstorage"' : null,
  ].filter(Boolean).join(' ');
  return { preferredDir, major, envPrefix: envPrefix || null };
}

export function listDirtyPathsOutsideProduct(repositoryRoot) {
  const statusRes = runStep('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], repositoryRoot, { trimOutput: false });
  if (!statusRes.ok || !statusRes.output) return [];
  const cfg = loadProjectConfig(repositoryRoot);
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const { entries } = parseGitPorcelainZ(statusRes.output);
  return entries
    .map((e) => e.path)
    .filter((p) => p !== '.harness/runtime' && !p.startsWith('.harness/runtime/') && !isEditableProductPath(p, sourceRoots, cfg.protectedPaths));
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ trimOutput?: boolean, env?: Record<string, string | undefined> | null, timeoutMs?: number }} [options]
 */
function runStep(command, args, cwd, { trimOutput = true, env = null, timeoutMs = stepTimeoutMs } = {}) {
  const effectiveEnv = buildChildNodeEnv(env);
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
    const errObj = error && typeof error === 'object' ? error : null;
    const stdoutPart = errObj && 'stdout' in errObj ? errObj.stdout : null;
    const stderrPart = errObj && 'stderr' in errObj ? errObj.stderr : null;
    const msgPart = error instanceof Error ? error.message : (errObj && 'message' in errObj ? errObj.message : null);
    const combined = [stdoutPart, stderrPart, msgPart]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join('\n')
      .trim();
    return { ok: false, output: combined };
  }
}

function collectFilesMatching(dir, predicate, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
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

function loadDeclaredPackages(repositoryRoot) {
  const pkgPath = resolve(repositoryRoot, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const names = new Set();
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      if (pkg[section] && typeof pkg[section] === 'object') {
        for (const name of Object.keys(pkg[section])) names.add(name);
      }
    }
    return names;
  } catch {
    return null;
  }
}

/**
 * Verificações mecânicas puras em Node/AST (0 dependências externas, portátil):
 *  - imports bare não declarados em package.json (respeitando node builtins e paths do tsconfig.json)
 *  - segredos hardcoded (chaves API / private keys) em código de produto
 * @param {{
 *   repositoryRoot: string,
 *   existingRoots: string[],
 *   projectDir?: string,
 *   protectedPaths?: string[],
 * }} options
 */
function runStaticChecks({ repositoryRoot, existingRoots, projectDir = repositoryRoot, protectedPaths = [] }) {
  const violations = [];
  const declared = loadDeclaredPackages(projectDir) ?? loadDeclaredPackages(repositoryRoot);
  const pathAliases = loadTsconfigPathAliases(projectDir);
  const allFiles = [];

  for (const rootRel of existingRoots) {
    collectFilesMatching(
      resolve(repositoryRoot, rootRel),
      () => true,
      allFiles,
    );
  }

  for (const absFile of allFiles) {
    const relPath = relative(repositoryRoot, absFile).replaceAll(sep, '/');
    if (isProtectedPath(relPath, protectedPaths)) continue;
    const isCode = codeFilePattern.test(absFile);

    if (isCode && declared) {
      const content = readFileSync(absFile, 'utf8');
      const seenUndeclared = new Set();
      for (const imp of extractAstImports(relPath, content)) {
        const spec = imp.specifier;
        if (matchesTsconfigAlias(spec, pathAliases)) continue;
        const pkgRoot = packageRootName(spec);
        if (!pkgRoot || isBuiltin(spec) || isBuiltin(pkgRoot) || declared.has(pkgRoot)) continue;
        if (seenUndeclared.has(pkgRoot)) continue;
        seenUndeclared.add(pkgRoot);
        violations.push(`undeclared_import: '${pkgRoot}' em ${relPath} (ausente em package.json)`);
      }
    }

    if (!isProductTestPath(relPath) && !skippedSecretFilenames.has(basename(absFile))) {
      const size = statSync(absFile).size;
      if (size > maxSecretScanBytes) continue;
      const buf = readFileSync(absFile);
      if (buf.includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? '';
        if (secretPatterns.some((re) => re.test(lineText))) {
          violations.push(`hardcoded_secret detectado em ${relPath}:L${i + 1}`);
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function upsertGitEntry(entriesByPath, path, deleted) {
  if (!path) return;
  const prev = entriesByPath.get(path);
  entriesByPath.set(path, { path, deleted: prev ? (prev.deleted && deleted) : deleted });
}

function parseGitPorcelainZ(output) {
  const tokens = output.split('\0');
  const entriesByPath = new Map();
  const untrackedFiles = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    upsertGitEntry(entriesByPath, firstPath, status.includes('D'));
    if (status === '??' && firstPath) untrackedFiles.add(firstPath);
    if (status.includes('R') || status.includes('C')) {
      upsertGitEntry(entriesByPath, tokens[i + 1], status.includes('R'));
      i += 1;
    }
  }
  return { entries: [...entriesByPath.values()], untrackedFiles };
}

function parseGitNameStatusZ(output) {
  const tokens = output.split('\0');
  const entriesByPath = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i]?.[0];
    if (!code) continue;
    if (code === 'R' || code === 'C') {
      upsertGitEntry(entriesByPath, tokens[i + 1], code === 'R');
      upsertGitEntry(entriesByPath, tokens[i + 2], false);
      i += 2;
    } else {
      upsertGitEntry(entriesByPath, tokens[i + 1], code === 'D');
      i += 1;
    }
  }
  return [...entriesByPath.values()];
}

function checkCommentDirectives(kind, raw, loc, violations) {
  const clean = kind === 'block' ? raw.replace(/^\/\*/u, '').replace(/\*\/$/u, '') : raw.replace(/^\/\//u, '');
  if (kind === 'block' && /^\s*\*?\s*eslint-disable\b/iu.test(clean)) {
    violations.push(`diff_guard: diretiva de bloco /* eslint-disable */ proibida em ${loc}`);
  } else if (kind === 'line') {
    const m = clean.match(/^\s*eslint-disable(-next-line|-line)?\b(.*)$/iu);
    if (m) {
      const variant = m[1] ?? '';
      const rules = (m[2] ?? '').split(/\s+--/u)[0].trim();
      if (!variant) violations.push(`diff_guard: supressão global '// eslint-disable' proibida em ${loc}`);
      else if (!/^[a-z0-9@/_-]+(?:\s*,\s*[a-z0-9@/_-]+)*$/iu.test(rules)) {
        violations.push(`diff_guard: '// eslint-disable${variant}' sem regra específica nomeada em ${loc}`);
      }
    }
  }
  if (/@ts-ignore\b/u.test(clean)) violations.push(`diff_guard: diretiva '@ts-ignore' proibida em ${loc}`);
  if (/@ts-nocheck\b/u.test(clean)) violations.push(`diff_guard: diretiva '@ts-nocheck' proibida em ${loc}`);
  const exp = clean.match(/@ts-expect-error\b(.*)$/u);
  if (exp && exp[1].replace(/^[\s:-]+/u, '').trim().length < 8) {
    violations.push(`diff_guard: '@ts-expect-error' exige descrição >= 8 caracteres em ${loc}`);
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
  for (const comment of extractJsTsComments(relPath, content)) {
    const commentLines = comment.text.split('\n');
    for (let offset = 0; offset < commentLines.length; offset += 1) {
      const lineNum = comment.startLine + offset;
      if (addedLineSet && !addedLineSet.has(lineNum)) continue;
      checkCommentDirectives(comment.kind, commentLines[offset], `${relPath}:L${lineNum}`, violations);
    }
  }
}

function collectAddedLinesByFile({ repositoryRoot, targets, baseCommitSha = null, untrackedFiles = new Set() }) {
  const addedByFile = new Map();
  if (targets.length === 0) return { ok: true, addedByFile };

  const diffRef = baseCommitSha ?? resolveGitHeadSha(repositoryRoot);
  const tracked = [];
  for (const rel of targets) {
    if (!diffRef || untrackedFiles.has(rel)) addedByFile.set(rel, null);
    else tracked.push(rel);
  }

  if (tracked.length > 0) {
    const diffRes = runStep('git', ['-c', 'core.quotepath=false', 'diff', '-U0', diffRef, '--', ...tracked], repositoryRoot, { trimOutput: false });
    if (!diffRes.ok) {
      return { ok: false, addedByFile: null, error: 'falha ao executar git diff para inspecionar linhas adicionadas.' };
    }
    let curFile = '';
    let curLine = 0;
    for (const raw of diffRes.output.split('\n')) {
      if (raw.startsWith('+++ b/')) { curFile = raw.slice(6); curLine = 0; }
      else if (raw.startsWith('@@ ')) { curLine = Number.parseInt(raw.match(/\+(\d+)/u)?.[1] ?? '0', 10); }
      else if (raw.startsWith('+') && !raw.startsWith('+++') && curFile && curLine > 0) {
        if (!addedByFile.has(curFile)) addedByFile.set(curFile, new Set());
        addedByFile.get(curFile).add(curLine);
        curLine += 1;
      }
    }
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

const resolveEslintCommand = (root) => [
  resolve(root, 'node_modules/.bin/eslint'),
  resolve(import.meta.dirname, '../../node_modules/.bin/eslint'),
].find(existsSync) ?? 'eslint';

const resolveProjectTsconfigPath = (projectDir) => [
  resolve(projectDir, 'tsconfig.app.json'),
  resolve(projectDir, 'tsconfig.json'),
].find(existsSync) ?? 'NONE';

/**
 * Executa as regras universais do eslint.config.js do Aegis apenas sobre as linhas adicionadas
 * (ou arquivos novos inteiros) quando o projeto delega `lintCommand` em project.json.
 * @param {{
 *   repositoryRoot: string,
 *   projectDir: string,
 *   existingRoots: string[],
 *   addedByFile?: Map<string, Set<number> | null> | null,
 *   diffError?: string | null,
 * }} options
 */
function runDiffAwareUniversalEslint({ repositoryRoot, projectDir, existingRoots, addedByFile = null, diffError = null }) {
  if (diffError) return { skipped: false, ok: false, violations: [`eslint_diff: ${diffError}`] };
  if (!addedByFile || addedByFile.size === 0 || existingRoots.length === 0) {
    return { skipped: true, ok: true, violations: [] };
  }

  const targets = [];
  for (const [rel, addedSet] of addedByFile.entries()) {
    if (!codeFilePattern.test(rel)) continue;
    if (addedSet === null || addedSet.size > 0) targets.push(rel);
  }
  if (targets.length === 0) return { skipped: true, ok: true, violations: [] };

  const repoConfig = resolve(repositoryRoot, 'eslint.config.js');
  const harnessConfig = resolve(import.meta.dirname, '../../eslint.config.js');
  const hasRepoEslintDeps = existsSync(resolve(repositoryRoot, 'node_modules/@eslint/js'));
  const configPath = (existsSync(repoConfig) && hasRepoEslintDeps) ? repoConfig : harnessConfig;
  if (!existsSync(configPath)) return { skipped: true, ok: true, violations: [] };

  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const realProjectDir = existsSync(projectDir) ? realpathSync(projectDir) : resolve(projectDir);
  const eslintCmd = resolveEslintCommand(realRoot);
  const tsConfigPath = resolveProjectTsconfigPath(realProjectDir);
  const res = spawnSync(eslintCmd, ['--config', configPath, '--format', 'json', ...targets], {
    cwd: realRoot,
    encoding: 'utf8',
    timeout: stepTimeoutMs,
    maxBuffer: stepMaxBufferBytes,
    env: buildChildNodeEnv({
      AEGIS_SRC_DIRS: existingRoots.join(','),
      AEGIS_ESLINT_INCLUDE_DELEGATED: '1',
      AEGIS_TSCONFIG_PATH: tsConfigPath,
    }),
  });

  if (res.error || res.status === 2) {
    const errText = [res.stderr, res.error?.message].filter((s) => typeof s === 'string' && s.trim()).join(' ').trim();
    return { skipped: false, ok: false, violations: [`eslint_diff: falha ao executar ESLint universal (${errText || `exit ${res.status}`})`] };
  }

  let parsed;
  try {
    parsed = JSON.parse(res.stdout || '[]');
  } catch {
    const errText = [res.stderr, res.stdout].filter((s) => typeof s === 'string' && s.trim()).join(' ').slice(0, 240);
    return { skipped: false, ok: false, violations: [`eslint_diff: saída JSON inválida do ESLint universal (${errText})`] };
  }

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
      const isError = msg?.fatal || msg?.severity === 2;
      const isWarn = !isError && msg?.severity === 1;
      if (!isError && !isWarn) continue;
      const line = Number.isInteger(msg.line) ? msg.line : null;
      const covered = !addedSet || (line !== null && addedSet.has(line)) || (msg.fatal && line === null);
      if (!covered) continue;
      const ruleTag = msg.ruleId ? ` [${msg.ruleId}]` : '';
      const formatted = `${rel}:L${line ?? '?'}${ruleTag} ${msg.message}`;
      if (isError) violations.push(formatted);
      else lintWarnings.push(`eslint_diff: ${formatted}`);
    }
  }

  return { skipped: false, ok: violations.length === 0, violations, warnings: lintWarnings };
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
  const normalizedAllow = [];
  let baseCommitSha = null;
  let untrackedFiles = new Set();
  const failScope = (msg) => {
    violations.push(msg);
    return { skipped: false, ok: false, changedProductFiles: [], changedTestFiles: [], baseCommitSha, untrackedFiles, violations, warnings };
  };

  for (const raw of allowPaths) {
    const rel = normalizeRepoRelativePath(repositoryRoot, raw);
    if (!rel || !isEditableProductPath(rel, sourceRoots, protectedPaths) || sourceRoots.includes(rel)) {
      violations.push(`--allow inválido fora da fronteira (${sourceRoots.join(', ')}/): ${raw}`);
    } else {
      normalizedAllow.push(rel);
    }
  }
  const normalizedOutside = new Set(allowOutsidePaths.map((raw) => normalizeRepoRelativePath(repositoryRoot, raw)).filter(Boolean));

  if (!runStep('git', ['rev-parse', '--is-inside-work-tree'], repositoryRoot).ok) {
    return failScope('Repositório git ausente ou inacessível; não é possível validar fronteira de escopo (use --skip-diff se intencional).');
  }

  const contractRead = readSafeContractText(contractPath);
  if (contractRead.status === 'SYMLINK_OR_INVALID') violations.push('contract.md não pode ser symlink ou não-arquivo.');
  const hasContract = contractRead.status === 'OK';

  if (hasContract && normalizedAllow.length > 0) {
    warnings.push('--allow ativo: contract.md presente foi desativado para esta checagem.');
  } else if (hasContract) {
    const stampCheck = validateContractStamp({ repositoryRoot, contractPath, sourceRoots });
    if (!stampCheck.ok) violations.push(stampCheck.reason);
    else baseCommitSha = stampCheck.baseCommitSha;
  }

  let changedEntries = [];
  if (baseCommitSha) {
    const diffRes = runStep('git', ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', baseCommitSha], repositoryRoot, { trimOutput: false });
    const untRes = runStep('git', ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], repositoryRoot, { trimOutput: false });
    if (!diffRes.ok || !untRes.ok) return failScope('Falha ao executar git diff/ls-files contra baseCommitSha; não é possível validar fronteira de escopo.');
    const merged = new Map(parseGitNameStatusZ(diffRes.output).map((item) => [item.path, item]));
    for (const rel of untRes.output.split('\0').filter(Boolean)) {
      untrackedFiles.add(rel);
      if (!merged.has(rel)) merged.set(rel, { path: rel, deleted: false });
    }
    changedEntries = [...merged.values()];
  } else {
    const statusRes = runStep('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], repositoryRoot, { trimOutput: false });
    if (!statusRes.ok) return failScope('Falha ao executar git status; não é possível validar fronteira de escopo.');
    ({ entries: changedEntries, untrackedFiles } = parseGitPorcelainZ(statusRes.output));
  }

  const authorizedPaths = normalizedAllow.length > 0
    ? normalizedAllow
    : (hasContract ? extractAuthorizedPaths(contractRead.text ?? '', sourceRoots, repositoryRoot, protectedPaths).authorizedPaths : []);

  const changedProductFiles = [];
  const changedTestFiles = [];
  const changedInProductRoots = [];

  for (const { path: relPath, deleted } of changedEntries) {
    if (relPath === '.harness/runtime' || relPath.startsWith('.harness/runtime/')) continue;
    if (!isEditableProductPath(relPath, sourceRoots, protectedPaths)) {
      if (!normalizedOutside.has(relPath)) violations.push(`FORA DA FRONTEIRA (${sourceRoots.join(', ')}/): ${relPath} alterado sem permissão`);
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
    if (isTest) {
      if (!isDeleted) changedTestFiles.push(absPath);
    } else {
      changedProductFiles.push(relPath);
    }
    if (authorizedPaths.length > 0) {
      const sourceLabel = normalizedAllow.length > 0 ? '--allow' : 'contract.md';
      if (!isPathCovered(relPath, authorizedPaths)) {
        violations.push(`${relPath} alterado fora dos arquivos autorizados em ${sourceLabel}`);
      } else if (isTest && isDeleted && !authorizedPaths.includes(relPath)) {
        violations.push(`Exclusão de arquivo de teste não autorizada explicitamente em ${sourceLabel}: ${relPath}`);
      }
    }
  }

  if (hasContract && normalizedAllow.length === 0 && changedInProductRoots.length === 0 && violations.length === 0) {
    violations.push(`Nenhuma alteração encontrada nas raízes de produto (${sourceRoots.join(', ')}/) sob contract.md ativo.`);
  }
  if (changedInProductRoots.length > 0 && authorizedPaths.length === 0 && violations.length === 0) {
    violations.push(hasContract
      ? `contract.md ativo não declara caminhos autorizados em ${sourceRoots.join(', ')}/ para: ${changedInProductRoots.join(', ')}`
      : `Alterações em ${sourceRoots.join(', ')}/ sem contract.md ativo nem --allow (${changedInProductRoots.join(', ')})`);
  }
  if (hasContract && normalizedAllow.length === 0 && changedInProductRoots.length > 0 && violations.length === 0) {
    const structural = verifyContractMarkdown({ repositoryRoot, contractPath, sourceRoots, skipFileLineChecks: true });
    if (!structural.ok) violations.push(...structural.errors.map((err) => `Contrato inválido: ${err}`));
  }

  if (baseCommitSha && violations.length > 0) {
    const currentHead = resolveGitHeadSha(repositoryRoot);
    if (currentHead && currentHead !== baseCommitSha) {
      warnings.push(
        `HEAD atual (${currentHead.slice(0, 12)}) avançou desde o selo (${baseCommitSha.slice(0, 12)}). Se houve git pull ou commit manual, reexecute ./aegis brief e ./aegis verify-contract; caso contrário, reverta commits/arquivos fora do escopo.`,
      );
    }
  }

  return { skipped: false, ok: violations.length === 0, changedProductFiles, changedTestFiles, baseCommitSha, untrackedFiles, violations, warnings };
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

const jestStatusMap = { passed: 'passed', pending: 'skipped', skipped: 'skipped', disabled: 'skipped', todo: 'todo' };

function createTestPathNormalizer(repositoryRoot, projectDir = repositoryRoot) {
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  return (filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) return '';
    let raw = filePath.trim();
    if (raw.startsWith('file://')) {
      try { raw = fileURLToPath(raw); } catch { /* mantém raw */ }
    }
    let abs = isAbsolute(raw) ? resolve(raw) : (existsSync(resolve(repositoryRoot, raw)) ? resolve(repositoryRoot, raw) : resolve(projectDir, raw));
    if (existsSync(abs)) abs = realpathSync(abs);
    const rel = relative(realRoot, abs);
    return (sep === '\\' ? rel.replaceAll('\\', '/') : rel).replace(/^\.\//u, '');
  };
}

function parseStructuredTestReport(reportPath, normalizePath) {
  if (!reportPath || !existsSync(reportPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (parsed?.schema === 'aegis.test_report.v1' && Array.isArray(parsed.tests)) {
      return parsed.tests.map((t) => ({ file: normalizePath(t?.file ?? ''), title: String(t?.title ?? ''), status: String(t?.status ?? 'failed') }));
    }
    if (Array.isArray(parsed?.testResults)) {
      return parsed.testResults.flatMap((suite) => {
        const file = normalizePath(suite?.name ?? '');
        return (Array.isArray(suite?.assertionResults) ? suite.assertionResults : []).map((a) => ({
          file,
          title: String(a?.title ?? ''),
          status: jestStatusMap[String(a?.status ?? 'failed').toLowerCase()] ?? 'failed',
        }));
      });
    }
    return null;
  } catch {
    return null;
  }
}

function detectDirectTestRunner(cmd) {
  if (!Array.isArray(cmd) || cmd.length === 0) return null;
  const bin = basename(cmd[0]).toLowerCase();
  if (bin === 'vitest' || bin === 'vitest.cmd' || (bin === 'npx' && cmd[1] === 'vitest')) return 'vitest';
  if (bin === 'jest' || bin === 'jest.cmd' || (bin === 'npx' && cmd[1] === 'jest')) return 'jest';
  return null;
}

function checkScenarioCoverage({ scenarios, scenarioIds, titles, contextLabel, target, enforceDistinct = true }) {
  if (scenarios > 0 && titles.length < scenarios) {
    target.push(`contract.md define ${scenarios} cenário(s), mas apenas ${titles.length} caso(s) folha ${contextLabel}`);
  }
  if (scenarioIds.length === 0) return;
  const candidates = scenarioIds.map((id) => ({
    id,
    idxs: titles.reduce((acc, t, idx) => (matchesScenarioId(t, id) ? [...acc, idx] : acc), []),
  }));
  const missing = candidates.filter((c) => c.idxs.length === 0).map((c) => c.id);
  if (missing.length > 0) {
    target.push(`Cenários do contract.md ausentes nos títulos folha ${contextLabel}: ${missing.join(', ')}`);
    return;
  }
  if (!enforceDistinct) return;
  const owner = new Map();
  const tryMatch = (si, seen) => candidates[si].idxs.some((ti) => {
    if (seen.has(ti)) return false;
    seen.add(ti);
    if (!owner.has(ti) || tryMatch(owner.get(ti), seen)) { owner.set(ti, si); return true; }
    return false;
  });
  let matched = 0;
  for (let i = 0; i < candidates.length; i += 1) if (tryMatch(i, new Set())) matched += 1;
  if (matched < scenarioIds.length) {
    target.push(`Cada cenário AC-* do contract.md exige um caso de teste folha distinto (${scenarioIds.join(', ')}).`);
  }
}

function executeProductTests({ repositoryRoot, projectDir, projectConfig, productTests, runtimeReportPath }) {
  mkdirSync(dirname(runtimeReportPath), { recursive: true });
  rmSync(runtimeReportPath, { force: true });
  const env = { TZ: 'UTC', NODE_ENV: process.env['NODE_ENV'] || 'test', CI: 'true', AEGIS_ROOT: '' };

  if (Array.isArray(projectConfig.testCommand)) {
    const [bin, ...args] = projectConfig.testCommand;
    const kind = detectDirectTestRunner(projectConfig.testCommand);
    if (kind === 'vitest') {
      return { res: runStep(bin, [...args, '--reporter=default', '--reporter=json', `--outputFile.json=${runtimeReportPath}`], projectDir, { env, timeoutMs: testStepTimeoutMs }), reportPath: runtimeReportPath, direct: true };
    }
    if (kind === 'jest') {
      return { res: runStep(bin, [...args, '--json', `--outputFile=${runtimeReportPath}`], projectDir, { env, timeoutMs: testStepTimeoutMs }), reportPath: runtimeReportPath, direct: true };
    }
    const res = runStep(bin, args, projectDir, { env, timeoutMs: testStepTimeoutMs });
    const reportPath = projectConfig.testReportFile
      ? (existsSync(resolve(repositoryRoot, projectConfig.testReportFile)) ? resolve(repositoryRoot, projectConfig.testReportFile) : resolve(projectDir, projectConfig.testReportFile))
      : null;
    return { res, reportPath, direct: false };
  }

  const hasTsTests = productTests.some((f) => /\.(?:ts|tsx|mts|cts)$/u.test(f));
  const reporterUrl = pathToFileURL(resolve(import.meta.dirname, 'node_test_reporter.mjs')).href;
  const nodeArgs = [
    ...(hasTsTests ? ['--import', 'tsx'] : []),
    '--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${runtimeReportPath}`,
    ...productTests,
  ];
  return { res: runStep('node', nodeArgs, repositoryRoot, { env, timeoutMs: testStepTimeoutMs }), reportPath: runtimeReportPath, direct: true };
}

function inspectTestFiles(testPaths) {
  const activeTestTitles = testPaths.flatMap((f) => extractActiveTestCases(f, readFileSync(f, 'utf8')).titles);
  return { declaredTestCases: activeTestTitles.length, activeTestTitles };
}

function findUncoveredChangedModules({ repositoryRoot, changedProductFiles, changedTestFiles }) {
  if (changedProductFiles.length === 0 || changedTestFiles.length === 0) return [];
  const testIds = new Set();
  const testImportStems = new Set();
  for (const absTest of changedTestFiles) {
    const content = readFileSync(absTest, 'utf8');
    for (const id of extractAstIdentifierLines(absTest, content).keys()) testIds.add(id);
    for (const imp of extractAstImports(absTest, content)) {
      const seg = imp.specifier.split('/').pop()?.replace(codeFilePattern, '');
      if (seg) testImportStems.add(seg);
    }
  }
  const uncovered = [];
  for (const rel of changedProductFiles) {
    if (!codeFilePattern.test(rel)) continue;
    const abs = resolve(repositoryRoot, rel);
    if (!existsSync(abs)) continue;
    const runtimeExports = extractFileSymbols(rel, readFileSync(abs, 'utf8'))
      .filter((s) => s.exported && s.kind !== 'INTERFACE' && s.kind !== 'TYPE_ALIAS')
      .map((s) => s.name);
    if (runtimeExports.length === 0) continue;
    const stem = basename(rel).replace(codeFilePattern, '');
    const referenced = testImportStems.has(stem) || runtimeExports.some((name) => testIds.has(name));
    if (!referenced) uncovered.push(rel);
  }
  return uncovered;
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
 * }} options
 */
export function runProductCheck({
  repositoryRoot,
  contractPath,
  skipDiff = false,
  allowPaths = [],
  allowOutsidePaths = [],
  sourceRoots = null,
}) {
  const results = [];
  const warnings = [];
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const projectDir = projectConfig.projectRoot ? resolve(repositoryRoot, projectConfig.projectRoot) : repositoryRoot;
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const existingRoots = effectiveRoots.filter((r) => existsSync(resolve(repositoryRoot, r)));

  // 1. Escopo git completo
  let changedProductFiles = [];
  let changedTestFiles = [];
  let scopeBaseCommitSha = null;
  let scopeUntrackedFiles = new Set();
  let diffAddedByFile = null;
  let diffCollectError = null;
  if (!skipDiff) {
    const scope = checkGitScope({
      repositoryRoot,
      contractPath,
      sourceRoots: effectiveRoots,
      protectedPaths,
      allowPaths,
      allowOutsidePaths,
    });
    changedProductFiles = scope.changedProductFiles;
    changedTestFiles = scope.changedTestFiles;
    scopeBaseCommitSha = scope.baseCommitSha;
    scopeUntrackedFiles = scope.untrackedFiles;
    warnings.push(...scope.warnings);
    if (!scope.skipped) {
      results.push({
        name: 'scope',
        ok: scope.ok,
        code: scope.ok ? 'PASS' : 'SCOPE_VIOLATION',
        summary: scope.ok
          ? `${scope.changedProductFiles.length} arquivo(s) de produto dentro da fronteira (${effectiveRoots.join(', ')}/)`
          : `${scope.violations.length} violação(ões) de escopo/fronteira`,
        fixHint: scope.ok
          ? null
          : 'Reverta alterações fora da fronteira/contrato ou atualize ## Arquivos no contract.md e peça ao humano para re-selar.',
        details: scope.violations,
      });
      if (!scope.ok) {
        warnings.push('Demais etapas (typecheck, lint, guardrails, testes) foram puladas por fail-fast devido à violação de fronteira/escopo.');
        return { ok: false, results, warnings };
      }
    }

    // 1b. Diff-Guard equilibrado (somente linhas adicionadas em arquivos de produção)
    const diffTargets = changedProductFiles.filter(
      (rel) => !isProtectedPath(rel, protectedPaths) && !isProductTestPath(rel) && existsSync(resolve(repositoryRoot, rel)),
    );
    if (diffTargets.length > 0) {
      const collectedDiff = collectAddedLinesByFile({
        repositoryRoot,
        targets: diffTargets,
        baseCommitSha: scopeBaseCommitSha,
        untrackedFiles: scopeUntrackedFiles,
      });
      diffAddedByFile = collectedDiff.addedByFile;
      diffCollectError = collectedDiff.ok ? null : (collectedDiff.error ?? null);
      const diffGuard = runDiffGuard({
        repositoryRoot,
        addedByFile: diffAddedByFile,
        diffError: diffCollectError ?? null,
      });
      results.push({
        name: 'diff_guard',
        ok: diffGuard.ok,
        code: diffGuard.ok ? 'PASS' : 'DIFF_GUARD_VIOLATION',
        summary: diffGuard.ok ? 'limpo (sem supressões cegas no diff)' : `${diffGuard.violations.length} violação(ões) no diff`,
        fixHint: diffGuard.ok
          ? null
          : 'Remova supressões cegas (eslint-disable/@ts-ignore/@ts-nocheck) das linhas adicionadas e corrija a causa raiz.',
        details: diffGuard.violations,
      });
    }
  }

  // Coleta arquivos TS/JS e testes nas raízes de produto (excluindo protectedPaths)
  const tsFiles = [];
  const lintableFiles = [];
  const productTests = [];
  for (const rootRel of existingRoots) {
    const absRoot = resolve(repositoryRoot, rootRel);
    const notProtected = (absPath) => !isProtectedPath(relative(repositoryRoot, absPath).replaceAll(sep, '/'), protectedPaths);
    collectFilesMatching(absRoot, (f) => notProtected(f) && /\.(?:ts|tsx|mts|cts)$/u.test(f) && !isProductTestPath(f), tsFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u.test(f) && !isProductTestPath(f), lintableFiles);
    collectFilesMatching(absRoot, (f) => notProtected(f) && isProductTestPath(f), productTests);
  }

  // 2. TypeScript typecheck (comando configurado em project.json ou padrão tsc --noEmit)
  if (projectConfig.typecheckCommand !== null) {
    if (Array.isArray(projectConfig.typecheckCommand)) {
      const res = runStep(projectConfig.typecheckCommand[0], projectConfig.typecheckCommand.slice(1), projectDir);
      results.push({
        name: 'typecheck',
        ok: res.ok,
        code: res.ok ? 'PASS' : 'TYPECHECK_FAILED',
        summary: res.ok ? '0 erros de tipo' : 'erros de tipo',
        fixHint: res.ok ? null : 'Corrija os erros de tipo reportados e revalide com ./aegis check.',
        details: res.ok ? [] : compactErrorLines(res.output),
      });
    } else if (tsFiles.length > 0) {
      const hasTsconfig = existsSync(resolve(projectDir, 'tsconfig.json'));
      const hasTsconfigApp = !hasTsconfig && existsSync(resolve(projectDir, 'tsconfig.app.json'));
      if (!hasTsconfig && !hasTsconfigApp) {
        results.push({
          name: 'typecheck',
          ok: false,
          code: 'TYPECHECK_CONFIG_MISSING',
          summary: 'tsconfig ausente',
          fixHint: 'Adicione tsconfig.json/tsconfig.app.json ou configure typecheckCommand em .harness/config/project.json.',
          details: ['Arquivos TypeScript encontrados, mas nem tsconfig.json nem tsconfig.app.json existem no projeto.'],
        });
      } else {
        const tscBin = resolve(projectDir, 'node_modules/.bin/tsc');
        const rootTscBin = resolve(repositoryRoot, 'node_modules/.bin/tsc');
        const cmd = existsSync(tscBin) ? tscBin : (existsSync(rootTscBin) ? rootTscBin : 'tsc');
        const tscArgs = hasTsconfig ? ['--noEmit'] : ['-p', 'tsconfig.app.json', '--noEmit'];
        const res = runStep(cmd, tscArgs, projectDir);
        results.push({
          name: 'typecheck',
          ok: res.ok,
          code: res.ok ? 'PASS' : 'TYPECHECK_FAILED',
          summary: res.ok ? '0 erros de tipo' : 'erros de tipo',
          fixHint: res.ok ? null : 'Corrija os erros de tipo reportados e revalide com ./aegis check.',
          details: res.ok ? [] : compactErrorLines(res.output),
        });
      }
    }
  }

  // 3. ESLint / lint (comando configurado em project.json ou padrão eslint nas raízes)
  if (projectConfig.lintCommand !== null) {
    if (Array.isArray(projectConfig.lintCommand)) {
      const res = runStep(projectConfig.lintCommand[0], projectConfig.lintCommand.slice(1), projectDir);
      results.push({
        name: 'eslint',
        ok: res.ok,
        code: res.ok ? 'PASS' : 'LINT_FAILED',
        summary: res.ok ? 'limpo' : 'violações de lint',
        fixHint: res.ok ? null : 'Corrija as violações de lint reportadas (sem eslint-disable cego) e revalide com ./aegis check.',
        details: res.ok ? [] : compactErrorLines(res.output),
      });

      // 3a. Regras universais do Aegis em modo diff-aware quando o projeto delega lintCommand
      if (!skipDiff) {
        const diffEslint = runDiffAwareUniversalEslint({
          repositoryRoot,
          projectDir,
          existingRoots,
          addedByFile: diffAddedByFile,
          diffError: diffCollectError ?? null,
        });
        if (!diffEslint.skipped) {
          if (Array.isArray(diffEslint.warnings) && diffEslint.warnings.length > 0) {
            warnings.push(...diffEslint.warnings.slice(0, 10));
          }
          results.push({
            name: 'eslint_diff',
            ok: diffEslint.ok,
            code: diffEslint.ok ? 'PASS' : 'LINT_DIFF_FAILED',
            summary: diffEslint.ok ? 'limpo (regras universais no diff)' : `${diffEslint.violations.length} violação(ões) universal(is) no diff`,
            fixHint: diffEslint.ok ? null : 'Corrija as regras universais do Aegis nas linhas adicionadas e revalide com ./aegis check.',
            details: diffEslint.violations,
          });
        }
      }
    } else if (lintableFiles.length > 0 && existingRoots.length > 0) {
      const eslintBin = resolveEslintCommand(repositoryRoot);
      const res = runStep(eslintBin, existingRoots, repositoryRoot, {
        env: { AEGIS_SRC_DIRS: existingRoots.join(',') },
      });
      results.push({
        name: 'eslint',
        ok: res.ok,
        code: res.ok ? 'PASS' : 'LINT_FAILED',
        summary: res.ok ? 'limpo' : 'violações de lint',
        fixHint: res.ok ? null : 'Corrija as violações de lint reportadas (sem eslint-disable cego) e revalide com ./aegis check.',
        details: res.ok ? [] : compactErrorLines(res.output),
      });
    }
  }

  // 3b. Guardrails extras configurados em project.json (ex.: segurança HTML, paridade de locales, SW manifest)
  for (const extra of projectConfig.extraChecks) {
    const res = runStep(extra.command[0], extra.command.slice(1), projectDir);
    results.push({
      name: extra.name,
      ok: res.ok,
      code: res.ok ? 'PASS' : 'EXTRA_CHECK_FAILED',
      summary: res.ok ? 'limpo' : 'violação detectada',
      fixHint: res.ok ? null : `Corrija as violações reportadas pelo guardrail ${extra.name} e revalide com ./aegis check.`,
      details: res.ok ? [] : compactErrorLines(res.output),
    });
  }

  // 4. Verificações estáticas puras em Node/AST (imports não declarados + segredos hardcoded)
  if (existingRoots.length > 0) {
    const staticRes = runStaticChecks({ repositoryRoot, existingRoots, projectDir, protectedPaths });
    results.push({
      name: 'static_checks',
      ok: staticRes.ok,
      code: staticRes.ok ? 'PASS' : 'STATIC_CHECK_FAILED',
      summary: staticRes.ok ? 'limpo (imports AST + segredos)' : `${staticRes.violations.length} violação(ões) estática(s)`,
      fixHint: staticRes.ok ? null : 'Remova segredos hardcoded ou corrija imports não declarados no package.json e revalide.',
      details: staticRes.violations,
    });
  }

  // 5. Testes reais de produto + verdade do runner + asserção mínima AST
  const contractRead = readSafeContractText(contractPath);
  const hasContract = contractRead.status === 'OK';
  const enforceContractTests = hasContract
    && allowPaths.length === 0
    && (changedProductFiles.length > 0 || changedTestFiles.length > 0);
  if (skipDiff && hasContract && allowPaths.length === 0) {
    warnings.push('--skip-diff ativo com contract.md presente: escopo git e obrigatoriedade de testes do contrato não foram cobrados.');
  }

  if (productTests.length === 0) {
    if (enforceContractTests) {
      results.push({
        name: 'product_tests',
        ok: false,
        code: 'TESTS_MISSING',
        summary: 'nenhum teste encontrado para o contrato',
        fixHint: 'Adicione um arquivo *.test.* cobrindo os cenários AC-* do contract.md e rode ./aegis check.',
        details: [
          `contract.md ativo com ${changedProductFiles.length} arquivo(s) alterado(s) em produto, mas nenhum arquivo *.test.* foi encontrado em ${effectiveRoots.join(', ')}/.`,
        ],
      });
    }
  } else if (projectConfig.testCommand !== null) {
    const runtimeReportPath = resolve(repositoryRoot, '.harness/runtime/test-report.json');
    const normalizePath = createTestPathNormalizer(repositoryRoot, projectDir);
    const { res, reportPath, direct } = executeProductTests({ repositoryRoot, projectDir, projectConfig, productTests, runtimeReportPath });
    const structuredTests = parseStructuredTestReport(reportPath, normalizePath);
    const coverageFailures = [];

    // Bloqueio universal de .only sobre TODA a suíte de testes de produto
    for (const absTestFile of productTests) {
      coverageFailures.push(...inspectTestFileAssertions(normalizePath(absTestFile), readFileSync(absTestFile, 'utf8')).onlyViolations);
    }

    const passedSuiteTitles = structuredTests
      ? structuredTests.filter((t) => t.status === 'passed').map((t) => t.title)
      : inspectTestFiles(productTests).activeTestTitles;

    if (hasContract && allowPaths.length === 0) {
      const scenarios = countContractScenarios(contractRead.text);
      const scenarioIds = extractScenarioIds(contractRead.text);

      if (!enforceContractTests) {
        checkScenarioCoverage({ scenarios, scenarioIds, titles: passedSuiteTitles, contextLabel: 'ativos', target: warnings, enforceDistinct: false });
      } else if (changedTestFiles.length === 0) {
        coverageFailures.push(`contract.md ativo com ${changedProductFiles.length} arquivo(s) de produto alterado(s), mas nenhum arquivo de teste (*.test.*/*.spec.*) foi adicionado ou modificado nesta alteração.`);
      } else {
        const changedTestRels = changedTestFiles.map(normalizePath);
        const changedSet = new Set(changedTestRels);
        for (let idx = 0; idx < changedTestFiles.length; idx += 1) {
          coverageFailures.push(...inspectTestFileAssertions(changedTestRels[idx], readFileSync(changedTestFiles[idx], 'utf8')).assertionViolations);
        }
        const uncoveredModules = findUncoveredChangedModules({ repositoryRoot, changedProductFiles, changedTestFiles });
        if (uncoveredModules.length > 0) {
          warnings.push(`Módulo(s) executável(is) alterado(s) sem referência nos testes modificados: ${uncoveredModules.join(', ')}`);
        }

        if (structuredTests !== null) {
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
          const passedChangedTitles = structuredTests.filter((e) => changedSet.has(e.file) && e.status === 'passed').map((e) => e.title);
          checkScenarioCoverage({ scenarios, scenarioIds, titles: passedChangedTitles, contextLabel: 'aprovados nos testes modificados', target: coverageFailures });
        } else if (direct) {
          if (res.ok) coverageFailures.push('Runner de testes não gerou relatório JSON estruturado em .harness/runtime/test-report.json.');
        } else {
          warnings.push('Runner customizado sem relatório JSON estruturado (configure testReportFile em .harness/config/project.json); aplicando fallback AST enxuto.');
          checkScenarioCoverage({ scenarios, scenarioIds, titles: inspectTestFiles(changedTestFiles).activeTestTitles, contextLabel: 'ativos nos testes modificados', target: coverageFailures });
        }
      }
    }

    const ok = res.ok && coverageFailures.length === 0;
    results.push({
      name: 'product_tests',
      ok,
      code: ok ? 'PASS' : (res.ok ? 'TEST_COVERAGE_OR_INTEGRITY_FAILED' : 'TESTS_FAILED'),
      summary: ok
        ? `${productTests.length} arquivo(s), ${passedSuiteTitles.length} caso(s) PASS`
        : (res.ok ? 'cobertura/integridade de testes incompleta' : 'falha nos testes de produto'),
      fixHint: ok
        ? null
        : (res.ok
          ? 'Remova .only/skip/testes ocos e garanta que todos os AC-* do contract.md passem nos testes modificados.'
          : 'Corrija os testes ou código falhando até toda a suíte passar em ./aegis check.'),
      details: [
        ...(res.ok ? [] : compactErrorLines(res.output, 20, { fromTail: true })),
        ...coverageFailures,
      ],
    });
  }

  const allPassed = results.every((r) => r.ok);
  return { ok: allPassed, results, warnings };
}

const lastCheckStampSchema = 'aegis.check_pass.v1';

function safeFileContentDigest(absPath) {
  let stats;
  try {
    stats = lstatSync(absPath);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
  return sha256(readFileSync(absPath));
}

/**
 * Calcula um fingerprint determinístico e fail-closed do estado verificado por `./aegis check`
 * (HEAD, working tree + conteúdo de arquivos alterados/untracked, contrato, selo e configs).
 * Retorna `null` se qualquer pré-condição estiver ausente/inválida, forçando reexecução.
 */
export function computeCheckStateFingerprint({ repositoryRoot, contractPath, contractVerifiedPath }) {
  const headSha = resolveGitHeadSha(repositoryRoot);
  if (!headSha) return null;

  const contractDigest = safeFileContentDigest(contractPath);
  const stampDigest = safeFileContentDigest(contractVerifiedPath);
  if (!contractDigest || !stampDigest) return null;

  const projectConfigDigest = safeFileContentDigest(resolve(repositoryRoot, '.harness/config/project.json'));
  const eslintConfigDigest = safeFileContentDigest(resolve(repositoryRoot, 'eslint.config.js'));
  if (projectConfigDigest === undefined || eslintConfigDigest === undefined) return null;

  let sourceRoots;
  try {
    sourceRoots = resolveSourceRoots(repositoryRoot);
  } catch {
    return null;
  }

  const statusRes = runStep('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], repositoryRoot, { trimOutput: false });
  if (!statusRes.ok) return null;

  const { entries } = parseGitPorcelainZ(statusRes.output);
  const dirtyEntries = [];
  for (const { path: relPath, deleted } of entries) {
    if (relPath === '.harness/runtime' || relPath.startsWith('.harness/runtime/')) continue;
    const absPath = resolve(repositoryRoot, relPath);
    let contentDigest = null;
    if (!deleted) {
      let stats;
      try {
        stats = lstatSync(absPath);
      } catch {
        return null;
      }
      if (stats.isSymbolicLink()) {
        contentDigest = `SYMLINK:${readlinkSync(absPath)}`;
      } else if (stats.isFile()) {
        contentDigest = sha256(readFileSync(absPath));
      } else {
        return null;
      }
    }
    dirtyEntries.push({ path: relPath, deleted, contentDigest });
  }
  dirtyEntries.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));

  return canonicalDigest({
    schema: lastCheckStampSchema,
    headSha,
    sourceRoots,
    contractDigest,
    stampDigest,
    projectConfigDigest,
    eslintConfigDigest,
    dirtyEntries,
  });
}

export async function writeCheckPassStamp({ repositoryRoot, contractPath, contractVerifiedPath, stampPath }) {
  if (existsSync(stampPath) && lstatSync(stampPath).isSymbolicLink()) {
    throw new Error('unsafe_last_check_stamp_symlink');
  }
  const stateDigest = computeCheckStateFingerprint({ repositoryRoot, contractPath, contractVerifiedPath });
  if (!stateDigest) return false;
  await writeFileAtomic(stampPath, `${JSON.stringify({ schema: lastCheckStampSchema, stateDigest }, null, 2)}\n`);
  return true;
}

export function clearCheckPassStamp(stampPath) {
  let stats;
  try {
    stats = lstatSync(stampPath);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  rmSync(stampPath, { force: true });
}

export function hasFreshCheckPassStamp({ repositoryRoot, contractPath, contractVerifiedPath, stampPath }) {
  let stats;
  try {
    stats = lstatSync(stampPath);
  } catch {
    return false;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(stampPath, 'utf8'));
  } catch {
    return false;
  }
  if (parsed?.schema !== lastCheckStampSchema || typeof parsed.stateDigest !== 'string' || !parsed.stateDigest) {
    return false;
  }
  const currentDigest = computeCheckStateFingerprint({ repositoryRoot, contractPath, contractVerifiedPath });
  return currentDigest !== null && currentDigest === parsed.stateDigest;
}

export function formatCheckReport(report) {
  const header = `[AEGIS][CHECK] ${report.ok ? 'PASS' : 'FAIL'}`;
  const lines = [header];
  for (const step of report.results) {
    lines.push(`- ${step.name}: ${step.ok ? 'PASS' : 'FAIL'} (${step.summary})`);
    if (!step.ok && step.details.length > 0) {
      for (const detail of step.details) {
        lines.push(`  ${detail}`);
      }
    }
    if (!step.ok && step.fixHint) {
      lines.push(`  Ação [${step.code ?? 'CHECK_FAILED'}]: ${step.fixHint}`);
    }
  }
  for (const warning of report.warnings ?? []) {
    lines.push(`- AVISO: ${warning}`);
  }
  return `${lines.join('\n')}\n`;
}
