import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, join, relative, resolve, sep } from 'node:path';
import { findForbiddenImportViolations, loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { compareCodeUnits } from './canonical_json.mjs';
import {
  collectWorkspacePackageMap,
  findNearestPackageConfigDir,
  loadDeclaredPackagesForFile,
  loadRepoRelativeTsconfigAliases,
} from './monorepo_context.mjs';
import { ignoredDirectoryNames, isProductTestPath, isProtectedPath } from './workspace_observer.mjs';
import { extractAstImports } from './workspace_skeleton.mjs';

const maxSecretScanBytes = 512 * 1024;
export const codeFilePattern = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;
export const pythonFilePattern = /\.(?:py|pyi)$/u;
export const ignoredCheckDirs = new Set(ignoredDirectoryNames);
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

/**
 * Percorre recursivamente `dir` (ignorando symlinks e diretórios padrão) coletando arquivos que satisfazem `predicate`.
 * @param {string} dir
 * @param {(absPath: string) => boolean} predicate
 * @param {string[]} [acc]
 * @returns {string[]}
 */
export function collectFilesMatching(dir, predicate, acc = []) {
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

function checkFileUndeclaredImports({ imports, relPath, declared, pathAliases, violations }) {
  const seenUndeclared = new Set();
  for (const imp of imports) {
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

function checkFileForbiddenImports({ imports, relPath, archRules, pathAliases, workspacePackages, violations }) {
  violations.push(...findForbiddenImportViolations({
    rules: archRules, relPath, imports: imports.map((item) => item.specifier), pathAliases, workspacePackages,
  }));
}

/** @param {{ absFile: any, relPath: any, repositoryRoot: any, projectDir: any, fallbackTsDir: any, archRules: any, hasForbidImportRules: any, workspacePackages: any, packageCache: any, dirCache: any, aliasesCache: any, violations: any, astLanguages?: string[] | null }} options */
function checkStaticCodeFile({
  absFile,
  relPath,
  repositoryRoot,
  projectDir,
  fallbackTsDir,
  archRules,
  hasForbidImportRules,
  workspacePackages,
  packageCache,
  dirCache,
  aliasesCache,
  violations,
  astLanguages = null,
}) {
  const declared = loadDeclaredPackagesForFile(repositoryRoot, projectDir, relPath, { packageCache, dirCache, workspacePackages });
  const checkForbidden = hasForbidImportRules && !isProductTestPath(relPath);
  // Preguiçoso: sem nenhuma checagem de import aplicável, nem lê nem parseia.
  // Com ambas, lê/parseia uma vez; ordem preservada (undeclared, depois forbidden).
  // A varredura de segredos segue separada, fora daqui.
  if (!declared && !checkForbidden) return;
  const tsDir = findNearestPackageConfigDir(repositoryRoot, relPath, 'tsconfig.json', dirCache) ?? fallbackTsDir;
  const fileAliases = loadRepoRelativeTsconfigAliases(repositoryRoot, tsDir, aliasesCache, astLanguages);
  const imports = extractAstImports(relPath, readFileSync(absFile, 'utf8'), { astLanguages });
  if (declared) checkFileUndeclaredImports({ imports, relPath, declared, pathAliases: fileAliases, violations });
  if (checkForbidden) checkFileForbiddenImports({ imports, relPath, archRules, pathAliases: fileAliases, workspacePackages, violations });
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
 * @param {{ repositoryRoot: string, existingRoots: string[], projectDir?: string, protectedPaths?: string[], astLanguages?: string[] | null }} options
 */
export function runStaticChecks({ repositoryRoot, existingRoots, projectDir = repositoryRoot, protectedPaths = [], astLanguages = null }) {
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
    packageCache: new Map(), dirCache: new Map(), aliasesCache: new Map(), violations, astLanguages,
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
