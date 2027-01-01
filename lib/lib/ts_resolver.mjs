import { Buffer } from 'node:buffer';
import { extname, posix, resolve } from 'node:path';
import { ts } from './typescript_loader.mjs';
import { isAstLanguageEnabled, jsTsExtensions } from './ast_adapters.mjs';
import { findNearestPackageConfigDir } from './monorepo_context.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';
import { readTsconfigPathOptions } from './workspace_skeleton.mjs';

export function isTsResolvablePath(relPath) {
  return typeof relPath === 'string' && jsTsExtensions.has(extname(relPath).toLowerCase());
}

function toVirtualPath(relPath) {
  return `/${relPath.replace(/^\/+/u, '')}`;
}

function normalizePathsToVirtualRoot(configDirRel, cfg) {
  if (!cfg?.paths) return null;
  const baseVirtual = configDirRel ? `/${configDirRel}` : '/';
  const effectiveBase = cfg.baseUrl ? posix.normalize(posix.join(baseVirtual, cfg.baseUrl)) : baseVirtual;
  /** @type {Record<string, string[]>} */
  const normalized = {};
  for (const [pattern, targets] of Object.entries(cfg.paths)) {
    if (!Array.isArray(targets)) continue;
    const mapped = targets
      .filter((t) => typeof t === 'string')
      .map((t) => posix.normalize(posix.join(effectiveBase, t)).replace(/^\/+/u, ''));
    if (mapped.length > 0) normalized[pattern] = mapped;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * @param {string | null} repositoryRoot
 * @param {string} configDirRel
 * @param {Record<string, string[]> | null} [rootPaths]
 */
/** @param {string | null} repositoryRoot @param {string} configDirRel @param {Record<string, string[]> | null} [rootPaths] @param {string[] | null} [astLanguages] */
function loadVirtualPathOptionsForDir(repositoryRoot, configDirRel, rootPaths = null, astLanguages = null) {
  if (!repositoryRoot) return {};
  const cleanDir = configDirRel ? configDirRel.replace(/^\/+|\/+$/gu, '') : '';
  const cfg = readTsconfigPathOptions(resolve(repositoryRoot, cleanDir), { astLanguages });
  const localPaths = normalizePathsToVirtualRoot(cleanDir, cfg);
  const merged = { ...(rootPaths ?? {}), ...(localPaths ?? {}) };
  if (Object.keys(merged).length === 0) return {};
  return { baseUrl: '/', paths: merged };
}

function loadDefaultConfigDirRel(repositoryRoot) {
  if (!repositoryRoot) return '';
  const { projectRoot } = loadProjectConfig(repositoryRoot);
  return projectRoot ? projectRoot.replace(/^\/+|\/+$/gu, '') : '';
}

function resolveCanonicalSymbol(checker, sym) {
  if (!sym) return null;
  const resolved = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
  if (!resolved || !Array.isArray(resolved.declarations) || resolved.declarations.length === 0) return null;
  return resolved;
}

function isTargetDeclarationInFile(node, targetSym) {
  if (!targetSym?.declarations) return false;
  const parent = node.parent;
  return Boolean(parent && targetSym.declarations.includes(parent) && parent.name === node);
}

function collectCandidateNamesInFile(sourceFile, targetName) {
  const names = new Set([targetName]);
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const { name: defaultName, namedBindings } = stmt.importClause;
    if (defaultName && defaultName.text !== targetName) names.add(defaultName.text);
    if (namedBindings && ts.isNamedImports(namedBindings)) {
      for (const el of namedBindings.elements) {
        if ((el.propertyName ?? el.name).text === targetName) names.add(el.name.text);
      }
    }
  }
  return names;
}

function isNamedDeclarationStatement(stmt) {
  return ts.isFunctionDeclaration(stmt)
    || ts.isClassDeclaration(stmt)
    || ts.isInterfaceDeclaration(stmt)
    || ts.isTypeAliasDeclaration(stmt)
    || ts.isEnumDeclaration(stmt);
}

function findStatementSymbol(checker, stmt, symName) {
  if (isNamedDeclarationStatement(stmt) && stmt.name?.text === symName) {
    return resolveCanonicalSymbol(checker, checker.getSymbolAtLocation(stmt.name));
  }
  if (!ts.isVariableStatement(stmt)) return null;
  for (const decl of stmt.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name) || decl.name.text !== symName) continue;
    const canonical = resolveCanonicalSymbol(checker, checker.getSymbolAtLocation(decl.name));
    if (canonical) return canonical;
  }
  return null;
}

function findModuleExportSymbol(checker, sourceFile, symName) {
  const moduleSym = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSym) return null;
  for (const exp of checker.getExportsOfModule(moduleSym)) {
    if (exp.name !== symName) continue;
    const canonical = resolveCanonicalSymbol(checker, exp);
    if (canonical) return canonical;
  }
  return null;
}

function findExportedSymbol(checker, sourceFile, symName) {
  const exported = findModuleExportSymbol(checker, sourceFile, symName);
  if (exported) return exported;
  for (const stmt of sourceFile.statements) {
    const found = findStatementSymbol(checker, stmt, symName);
    if (found) return found;
  }
  return null;
}

function buildVirtualWorkspace(observedTextPaths, sourceBytesByPath) {
  const virtualTextByPath = new Map();
  const virtualDirs = new Set(['/']);
  const rootNames = [];

  for (const relPath of observedTextPaths) {
    if (!isTsResolvablePath(relPath)) continue;
    const rawBytes = sourceBytesByPath.get(relPath);
    if (!rawBytes) continue;
    const vPath = toVirtualPath(relPath);
    virtualTextByPath.set(vPath, Buffer.from(rawBytes).toString('utf8'));
    rootNames.push(vPath);
    let dir = posix.dirname(vPath);
    while (dir && !virtualDirs.has(dir)) {
      virtualDirs.add(dir);
      const next = posix.dirname(dir);
      if (next === dir) break;
      dir = next;
    }
  }
  return { virtualTextByPath, virtualDirs, rootNames };
}

function createVirtualCompilerHost(virtualTextByPath, virtualDirs) {
  const sfCache = new Map();
  return {
    getSourceFile(fileName, languageVersion) {
      if (sfCache.has(fileName)) return sfCache.get(fileName);
      const text = virtualTextByPath.get(fileName);
      if (text === undefined) return undefined;
      const sf = ts.createSourceFile(fileName, text, languageVersion, true);
      sfCache.set(fileName, sf);
      return sf;
    },
    getDefaultLibFileName: () => '/__aegis_nolib__.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (f) => virtualTextByPath.has(f),
    readFile: (f) => virtualTextByPath.get(f),
    directoryExists: (d) => virtualDirs.has(d.replace(/\/+$/u, '') || '/'),
    getDirectories: () => [],
  };
}

function createProgramRuntime(virtualTextByPath, virtualDirs, rootNames, pathOptions) {
  const compilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowJs: true,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    esModuleInterop: true,
    ...pathOptions,
  };
  const host = createVirtualCompilerHost(virtualTextByPath, virtualDirs);
  const program = ts.createProgram(rootNames, compilerOptions, host);
  const checker = program.getTypeChecker();
  const targetSymCache = new Map();

  function getTargetSymbol(definedIn, symbolName) {
    const key = `${definedIn}\0${symbolName}`;
    if (targetSymCache.has(key)) return targetSymCache.get(key);
    const sf = program.getSourceFile(toVirtualPath(definedIn));
    const resolved = sf ? findExportedSymbol(checker, sf, symbolName) : null;
    targetSymCache.set(key, resolved);
    return resolved;
  }

  return { program, checker, getTargetSymbol };
}

function findReferenceLinesInRuntime(runtime, symbolName, definedIn, candidatePath) {
  const targetSym = runtime.getTargetSymbol(definedIn, symbolName);
  if (!targetSym) return null;
  const candidateVPath = toVirtualPath(candidatePath);
  if (targetSym.declarations.some((decl) => decl.getSourceFile()?.fileName === candidateVPath)) {
    return [];
  }
  const candidateSf = runtime.program.getSourceFile(candidateVPath);
  if (!candidateSf) return null;

  const candidateNames = collectCandidateNamesInFile(candidateSf, symbolName);
  const lines = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && candidateNames.has(node.text)) {
      let sym = null;
      if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
        sym = runtime.checker.getShorthandAssignmentValueSymbol(node.parent);
      } else if (!isTargetDeclarationInFile(node, targetSym)) {
        sym = runtime.checker.getSymbolAtLocation(node);
      }
      if (resolveCanonicalSymbol(runtime.checker, sym) === targetSym) {
        const line = candidateSf.getLineAndCharacterOfPosition(node.getStart(candidateSf)).line + 1;
        if (lines[lines.length - 1] !== line) lines.push(line);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(candidateSf);
  return lines;
}

function discoverTsconfigScopes(repositoryRoot, observedTextPaths, defaultDirRel) {
  const dirCache = new Map();
  const scopeByRelPath = new Map();
  const distinctScopes = new Set();
  if (!repositoryRoot) {
    return { scopeByRelPath, distinctScopes, dirCache };
  }
  for (const relPath of observedTextPaths) {
    if (!isTsResolvablePath(relPath)) continue;
    const scope = findNearestPackageConfigDir(repositoryRoot, relPath, 'tsconfig.json', dirCache) ?? defaultDirRel;
    scopeByRelPath.set(relPath, scope);
    distinctScopes.add(scope);
  }
  return { scopeByRelPath, distinctScopes, dirCache };
}

/** @param {{ repositoryRoot: string | null, observedTextPaths: string[], sourceBytesByPath: Map<string, Uint8Array> | null, astLanguages?: string[] | null }} options */
function buildResolver({ repositoryRoot, observedTextPaths, sourceBytesByPath, astLanguages = null }) {
  const { virtualTextByPath, virtualDirs, rootNames } = buildVirtualWorkspace(observedTextPaths, sourceBytesByPath);
  if (rootNames.length === 0) return null;

  const defaultDirRel = loadDefaultConfigDirRel(repositoryRoot);
  const rootPaths = repositoryRoot
    ? normalizePathsToVirtualRoot('', readTsconfigPathOptions(resolve(repositoryRoot), { astLanguages }))
    : null;
  const { scopeByRelPath, distinctScopes } = discoverTsconfigScopes(repositoryRoot, observedTextPaths, defaultDirRel);

  // Fast-path de programa único quando há 0 ou 1 tsconfig.json no workspace.
  if (distinctScopes.size <= 1) {
    const singleScope = distinctScopes.size === 1 ? [...distinctScopes][0] : defaultDirRel;
    const pathOptions = loadVirtualPathOptionsForDir(repositoryRoot, singleScope, singleScope ? rootPaths : null, astLanguages);
    const runtime = createProgramRuntime(virtualTextByPath, virtualDirs, rootNames, pathOptions);
    return {
      findReferenceLines(symbolName, definedIn, candidatePath) {
        if (!isTsResolvablePath(definedIn) || !isTsResolvablePath(candidatePath)) return null;
        return findReferenceLinesInRuntime(runtime, symbolName, definedIn, candidatePath);
      },
    };
  }

  // Monorepo com múltiplos tsconfig.json: programas virtuais preguiçosos por escopo de pacote.
  const runtimeByScope = new Map();
  function getRuntimeForScope(scopeDir) {
    if (runtimeByScope.has(scopeDir)) return runtimeByScope.get(scopeDir);
    const pathOptions = loadVirtualPathOptionsForDir(repositoryRoot, scopeDir, scopeDir ? rootPaths : null, astLanguages);
    const runtime = createProgramRuntime(virtualTextByPath, virtualDirs, rootNames, pathOptions);
    runtimeByScope.set(scopeDir, runtime);
    return runtime;
  }

  return {
    findReferenceLines(symbolName, definedIn, candidatePath) {
      if (!isTsResolvablePath(definedIn) || !isTsResolvablePath(candidatePath)) return null;
      const scopeDir = scopeByRelPath.get(candidatePath) ?? defaultDirRel;
      return findReferenceLinesInRuntime(getRuntimeForScope(scopeDir), symbolName, definedIn, candidatePath);
    },
  };
}

/**
 * Cria um resolvedor semântico in-process baseado no TypeChecker do
 * TypeScript sobre os arquivos já observados em RAM. Sem cache entre
 * chamadas: o Map de bytes pode mutar sob o mesmo digest/contagem e um
 * resolver velho responderia sobre conteúdo que já não existe.
 */
function resolveSelectedAstLanguages(astLanguages, repositoryRoot) {
  if (astLanguages === undefined && repositoryRoot) return loadProjectConfig(repositoryRoot).astLanguages;
  return astLanguages;
}

export function createWorkspaceTsResolver({
  repositoryRoot = null,
  observedTextPaths = [],
  sourceBytesByPath = null,
  astLanguages = undefined,
}) {
  const selected = resolveSelectedAstLanguages(astLanguages, repositoryRoot);
  if (!isAstLanguageEnabled(selected ?? null, 'typescript')) return null;
  if (!sourceBytesByPath || observedTextPaths.length === 0) return null;
  try {
    return buildResolver({ repositoryRoot, observedTextPaths, sourceBytesByPath, astLanguages: selected ?? null });
  } catch {
    return null;
  }
}
