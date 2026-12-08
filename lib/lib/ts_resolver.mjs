import { Buffer } from 'node:buffer';
import { extname, posix, resolve } from 'node:path';
import ts from 'typescript';
import { loadProjectConfig } from './workspace_observer.mjs';
import { readTsconfigPathOptions } from './workspace_skeleton.mjs';

const tsResolverExtensions = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const resolverCache = new WeakMap();

export function isTsResolvablePath(relPath) {
  return typeof relPath === 'string' && tsResolverExtensions.has(extname(relPath).toLowerCase());
}

function toVirtualPath(relPath) {
  return `/${relPath.replace(/^\/+/u, '')}`;
}

function loadVirtualPathOptions(repositoryRoot) {
  if (!repositoryRoot) return {};
  const { projectRoot } = loadProjectConfig(repositoryRoot);
  const configDirRel = projectRoot ? projectRoot.replace(/^\/+|\/+$/gu, '') : '';
  const cfg = readTsconfigPathOptions(resolve(repositoryRoot, configDirRel));
  if (!cfg?.paths) return {};
  const baseDirVirtual = configDirRel ? `/${configDirRel}` : '/';
  const baseUrl = cfg.baseUrl
    ? posix.normalize(posix.join(baseDirVirtual, cfg.baseUrl))
    : baseDirVirtual;
  return { baseUrl, paths: cfg.paths };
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

function buildResolver({ repositoryRoot, observedTextPaths, sourceBytesByPath }) {
  const { virtualTextByPath, virtualDirs, rootNames } = buildVirtualWorkspace(observedTextPaths, sourceBytesByPath);
  if (rootNames.length === 0) return null;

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
    ...loadVirtualPathOptions(repositoryRoot),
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

  /**
   * Retorna as linhas (1-based) em `candidatePath` que referenciam semanticamente
   * `symbolName` definido em `definedIn`. Retorna `null` para sinalizar fallback léxico
   * quando o arquivo/símbolo não é resolvível pelo programa TypeScript.
   */
  function findReferenceLines(symbolName, definedIn, candidatePath) {
    if (!isTsResolvablePath(definedIn) || !isTsResolvablePath(candidatePath)) return null;
    const targetSym = getTargetSymbol(definedIn, symbolName);
    if (!targetSym) return null;
    const candidateVPath = toVirtualPath(candidatePath);
    if (targetSym.declarations.some((decl) => decl.getSourceFile()?.fileName === candidateVPath)) {
      return [];
    }
    const candidateSf = program.getSourceFile(candidateVPath);
    if (!candidateSf) return null;

    const candidateNames = collectCandidateNamesInFile(candidateSf, symbolName);
    const lines = [];
    const visit = (node) => {
      if (ts.isIdentifier(node) && candidateNames.has(node.text)) {
        let sym = null;
        if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
          sym = checker.getShorthandAssignmentValueSymbol(node.parent);
        } else if (!isTargetDeclarationInFile(node, targetSym)) {
          sym = checker.getSymbolAtLocation(node);
        }
        if (resolveCanonicalSymbol(checker, sym) === targetSym) {
          const line = candidateSf.getLineAndCharacterOfPosition(node.getStart(candidateSf)).line + 1;
          if (lines[lines.length - 1] !== line) lines.push(line);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(candidateSf);
    return lines;
  }

  return { findReferenceLines };
}

/**
 * Cria (ou reutiliza por snapshot em memória) um resolvedor semântico in-process
 * baseado no TypeChecker do TypeScript sobre os arquivos já observados em RAM.
 */
export function createWorkspaceTsResolver({
  repositoryRoot = null,
  observedTextPaths = [],
  sourceBytesByPath = null,
  snapshotDigest = null,
}) {
  if (!sourceBytesByPath || observedTextPaths.length === 0) return null;
  const cached = resolverCache.get(sourceBytesByPath);
  if (cached && cached.snapshotDigest === snapshotDigest && cached.fileCount === observedTextPaths.length) {
    return cached.resolver;
  }
  try {
    const resolver = buildResolver({ repositoryRoot, observedTextPaths, sourceBytesByPath });
    resolverCache.set(sourceBytesByPath, { snapshotDigest, fileCount: observedTextPaths.length, resolver });
    return resolver;
  } catch {
    return null;
  }
}
