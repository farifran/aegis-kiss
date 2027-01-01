import { lstatSync, readdirSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';
import { compareCodeUnits } from './canonical_json.mjs';
import { readSafeJson } from './safe_fs.mjs';
import { loadTsconfigPathAliases } from './workspace_skeleton.mjs';

const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// D2: normaliza . e .. internos (packages/web/../core -> packages/core) e
// rejeita só o que escapa da raiz (../, a/../../b); null = escapando.
function normalizeRelPath(relPath) {
  const slashed = String(relPath ?? '').replaceAll('\\', '/').replace(/^\/+/u, '');
  if (!slashed) return '';
  const normalized = posix.normalize(slashed).replace(/\/+$/u, '');
  if (normalized === '.') return '';
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

function isEscapingRelPath(normalized) {
  return normalized === '..' || normalized.startsWith('../');
}

function isRegularNonSymlinkFile(absPath) {
  try {
    const stat = lstatSync(absPath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function hasSafeRegularConfigFile(repositoryRoot, dirRel, filename) {
  const cleanDir = normalizeRelPath(dirRel);
  if (cleanDir === null || /[/\\]/u.test(filename) || filename === '..') return false;
  const absDir = cleanDir ? resolve(repositoryRoot, cleanDir) : resolve(repositoryRoot);
  return isRegularNonSymlinkFile(resolve(absDir, filename));
}

function parentPosixDir(dirRel) {
  if (!dirRel) return null;
  const parent = posix.dirname(dirRel);
  if (parent === '.' || parent === dirRel) return '';
  return parent;
}

/**
 * Localiza o diretório relativo à raiz do repositório que contém o arquivo de configuração
 * (`tsconfig.json`, `package.json`, etc.) mais próximo de `relPath`.
 * Usa cache fornecido pelo chamador (sem estado global mutável).
 * @param {string} repositoryRoot
 * @param {string} relPath
 * @param {string} filename
 * @param {Map<string, string | null>} [cache]
 * @returns {string | null}
 */
export function findNearestPackageConfigDir(repositoryRoot, relPath, filename, cache = new Map()) {
  const normalized = normalizeRelPath(relPath);
  if (!repositoryRoot || !filename || normalized === null) return null;
  const startDir = posix.dirname(normalized);
  /** @type {string | null} */
  let dir = startDir === '.' ? '' : startDir;
  const visitedKeys = [];
  const finish = (result) => {
    for (const visited of visitedKeys) cache.set(visited, result);
    return result;
  };

  while (dir !== null) {
    const key = `${filename}\0${dir}`;
    if (cache.has(key)) return finish(cache.get(key) ?? null);
    visitedKeys.push(key);
    if (hasSafeRegularConfigFile(repositoryRoot, dir, filename)) return finish(dir);
    dir = parentPosixDir(dir);
  }
  return finish(null);
}

function aliasIdentityKey(alias) {
  return `${alias.prefix}\0${alias.hasWildcard ? '*' : ''}\0${alias.suffix}`;
}

function rebaseAliasTargets(aliases, dirRel) {
  // Targets internos com .. rebased normalmente; só os que escapam da raiz caem.
  return aliases.flatMap((alias) => {
    const targets = alias.targets
      .map((target) => posix.normalize(posix.join(dirRel, String(target).replaceAll('\\', '/'))))
      .filter((target) => !isEscapingRelPath(target));
    return targets.length > 0 ? [{ ...alias, targets }] : [];
  });
}

/** @param {string} repositoryRoot @param {Map<string, any> | null} aliasesCache @param {string[] | null} [astLanguages] */
function loadCachedRootAliases(repositoryRoot, aliasesCache, astLanguages = null) {
  if (aliasesCache?.has('')) return aliasesCache.get('') ?? [];
  const rootAliases = rebaseAliasTargets(loadTsconfigPathAliases(repositoryRoot, { astLanguages }), '');
  if (aliasesCache) aliasesCache.set('', rootAliases);
  return rootAliases;
}

function mergePackageAndRootAliases(pkgAliases, rootAliases) {
  const seen = new Set(pkgAliases.map(aliasIdentityKey));
  const merged = [...pkgAliases];
  for (const rootAlias of rootAliases) {
    if (!seen.has(aliasIdentityKey(rootAlias))) merged.push(rootAlias);
  }
  // Prefixo mais longo vence (semântica TS); sort estável preserva a
  // precedência do pacote em empates de especificidade.
  merged.sort((a, b) => (b.prefix.length + b.suffix.length) - (a.prefix.length + a.suffix.length)
    || Number(a.hasWildcard) - Number(b.hasWildcard));
  return merged;
}

/**
 * Carrega aliases de `tsconfig.json` para `tsconfigDirRel` com todos os targets
 * rebased para caminhos relativos à raiz do repositório, mesclando sobre o
 * `tsconfig.json` da raiz (aliases do pacote têm precedência).
 * @param {string} repositoryRoot
 * @param {string} [tsconfigDirRel]
 * @param {Map<string, Array<{ prefix: string, suffix: string, hasWildcard: boolean, targets: string[] }>> | null} [aliasesCache]
 * @param {string[] | null} [astLanguages]
 */
export function loadRepoRelativeTsconfigAliases(repositoryRoot, tsconfigDirRel = '', aliasesCache = null, astLanguages = null) {
  if (!repositoryRoot) return [];
  const cleanDir = normalizeRelPath(tsconfigDirRel);
  if (cleanDir === null) return [];
  if (aliasesCache?.has(cleanDir)) return aliasesCache.get(cleanDir) ?? [];

  const rootAliases = loadCachedRootAliases(repositoryRoot, aliasesCache, astLanguages);
  if (!cleanDir) return rootAliases;

  const pkgAliases = rebaseAliasTargets(loadTsconfigPathAliases(resolve(repositoryRoot, cleanDir), { astLanguages }), cleanDir);
  const merged = mergePackageAndRootAliases(pkgAliases, rootAliases);
  if (aliasesCache) aliasesCache.set(cleanDir, merged);
  return merged;
}

function collectDeclaredWorkspaceGlobs(repositoryRoot) {
  const rootPkg = readSafeJson(resolve(repositoryRoot, 'package.json'), { repositoryRoot });
  if (rootPkg.status !== 'OK' || !rootPkg.value || typeof rootPkg.value !== 'object') return [];
  const raw = rootPkg.value.workspaces;
  if (Array.isArray(raw)) return raw.filter((item) => typeof item === 'string');
  if (raw && typeof raw === 'object' && Array.isArray(raw.packages)) {
    return raw.packages.filter((item) => typeof item === 'string');
  }
  return [];
}

function scanSingleLevelWorkspaceGlob(repositoryRoot, parentRel, pkgDirs) {
  const parentAbs = parentRel ? resolve(repositoryRoot, parentRel) : resolve(repositoryRoot);
  try {
    for (const entry of readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidateRel = parentRel ? posix.join(parentRel, entry.name) : entry.name;
      if (hasSafeRegularConfigFile(repositoryRoot, candidateRel, 'package.json')) {
        pkgDirs.add(candidateRel);
      }
    }
  } catch {
    // Diretório de workspace ausente ou ilegível: ignora sem falhar.
  }
}

function collectWorkspaceDirsFromGlobs(repositoryRoot, pkgDirs) {
  for (const rawPattern of collectDeclaredWorkspaceGlobs(repositoryRoot)) {
    const pattern = normalizeRelPath(rawPattern);
    if (!pattern || pattern.startsWith('!')) continue;
    if (!pattern.includes('*')) {
      if (hasSafeRegularConfigFile(repositoryRoot, pattern, 'package.json')) pkgDirs.add(pattern);
      continue;
    }
    if (pattern.endsWith('/*')) {
      scanSingleLevelWorkspaceGlob(repositoryRoot, pattern.slice(0, -2), pkgDirs);
    }
  }
}

/**
 * Coleta um mapa determinístico `Map<packageName, packageDirRel>` de todos os
 * subpacotes do workspace encontrados via `relPaths` e `package.json#workspaces`.
 * @param {string} repositoryRoot
 * @param {string[]} [relPaths]
 * @returns {Map<string, string>}
 */
export function collectWorkspacePackageMap(repositoryRoot, relPaths = []) {
  if (!repositoryRoot) return new Map();
  const dirCache = new Map();
  const pkgDirs = new Set();

  for (const relPath of Array.isArray(relPaths) ? relPaths : []) {
    const dirRel = findNearestPackageConfigDir(repositoryRoot, relPath, 'package.json', dirCache);
    if (dirRel) pkgDirs.add(dirRel);
  }
  collectWorkspaceDirsFromGlobs(repositoryRoot, pkgDirs);

  /** @type {Array<[string, string]>} */
  const pairs = [];
  for (const dirRel of [...pkgDirs].sort(compareCodeUnits)) {
    const pkgRes = readSafeJson(resolve(repositoryRoot, dirRel, 'package.json'), { repositoryRoot });
    if (pkgRes.status !== 'OK' || !pkgRes.value || typeof pkgRes.value !== 'object') continue;
    const name = typeof pkgRes.value.name === 'string' ? pkgRes.value.name.trim() : '';
    if (name) pairs.push([name, dirRel]);
  }
  pairs.sort((a, b) => compareCodeUnits(a[0], b[0]));
  return new Map(pairs);
}

function readPackageDepsAtDir(repositoryRoot, dirRel, packageCache) {
  if (packageCache.has(dirRel)) return packageCache.get(dirRel) ?? null;
  const absPkg = dirRel ? resolve(repositoryRoot, dirRel, 'package.json') : resolve(repositoryRoot, 'package.json');
  const pkgRes = readSafeJson(absPkg, { repositoryRoot });
  if (pkgRes.status !== 'OK' || !pkgRes.value || typeof pkgRes.value !== 'object') {
    packageCache.set(dirRel, null);
    return null;
  }
  const names = new Set();
  for (const section of dependencySections) {
    const bucket = pkgRes.value[section];
    if (bucket && typeof bucket === 'object') {
      for (const depName of Object.keys(bucket)) names.add(depName);
    }
  }
  packageCache.set(dirRel, names);
  return names;
}

function toRepoRelDir(repositoryRoot, absDir) {
  if (!absDir) return '';
  const rel = relative(resolve(repositoryRoot), resolve(absDir)).replaceAll(sep, '/');
  if (!rel || rel === '.') return '';
  if (isEscapingRelPath(rel)) return null;
  return rel;
}

function collectCandidatePackageDirs(repositoryRoot, projectDir, relPath, dirCache) {
  const dirs = new Set();
  const nearestDir = findNearestPackageConfigDir(repositoryRoot, relPath, 'package.json', dirCache);
  if (nearestDir !== null) dirs.add(nearestDir);
  const projectRel = toRepoRelDir(repositoryRoot, projectDir);
  if (projectRel !== null) dirs.add(projectRel);
  dirs.add('');
  return dirs;
}

/**
 * Carrega o conjunto efetivo de pacotes declarados para `relPath` unindo:
 * `package.json` mais próximo do arquivo, `projectDir`, raiz do repositório e nomes
 * de pacotes do workspace. Retorna `null` se nenhum `package.json` existir.
 * @param {string} repositoryRoot
 * @param {string} projectDir
 * @param {string} relPath
 * @param {{
 *   packageCache?: Map<string, Set<string> | null>,
 *   dirCache?: Map<string, string | null>,
 *   workspacePackages?: Map<string, string> | null,
 * }} [options]
 * @returns {Set<string> | null}
 */
export function loadDeclaredPackagesForFile(
  repositoryRoot,
  projectDir,
  relPath,
  { packageCache = new Map(), dirCache = new Map(), workspacePackages = null } = {},
) {
  let foundAnyManifest = false;
  const union = new Set();
  for (const dirRel of collectCandidatePackageDirs(repositoryRoot, projectDir, relPath, dirCache)) {
    const deps = readPackageDepsAtDir(repositoryRoot, dirRel, packageCache);
    if (!deps) continue;
    foundAnyManifest = true;
    for (const dep of deps) union.add(dep);
  }
  if (!foundAnyManifest) return null;
  if (workspacePackages instanceof Map) {
    for (const pkgName of workspacePackages.keys()) union.add(pkgName);
  }
  return union;
}
