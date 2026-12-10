/**
 * Aegis Workspace Skeleton AST Extractor
 *
 * Fronteira do Ecossistema (ARCH-STRICT-EXPLICIT-MODULES / ARCH-PARSIMONY / CONST-KISS):
 * 1. Suporte de 1ª Classe (Nativo): TypeScript e JavaScript (.ts, .tsx, .js, .jsx, .mjs, .cjs)
 *    operam via analisador sintático oficial da linguagem (TypeScript Compiler API).
 *    Extrai contratos públicos completos: interfaces com generics/herança, type aliases,
 *    enums, assinaturas de funções com tipos de retorno, assinaturas públicas de classes
 *    e docstrings JSDoc, com corpos despojados (stripped bodies).
 *
 * 2. Suporte Auxiliar (Melhor Esforço): Scripts de suporte (.py, .sh) utilizam extração
 *    leve restrita a declarações de nível superior (funções, classes e constantes de topo).
 *
 * 3. Vedação de Compiladores Concorrentes: Em obediência ao princípio CONST-KISS, o Harness
 *    rejeita a criação de parsers manuais ou expansão de regexes artesanais para múltiplas
 *    linguagens. Caso o repositório adote formalmente outro ecossistema como núcleo de
 *    produto (ex: microsserviço Python), o suporte deverá delegar exclusivamente ao parser
 *    oficial daquela linguagem (ex: subprocesso nativo com 'import ast'), garantindo
 *    falsificabilidade e pureza sem inflar a complexidade do Harness.
 */

import { Buffer } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, posix, resolve } from 'node:path';
import { loadTypeScript, ts } from './typescript_loader.mjs';
import { analyzeFilesWithAstAdapters, analyzeSingleFileWithAstAdapter, jsTsExtensions, maxDocCommentLength, maxSignatureLength } from './ast_adapters.mjs';
import { canonicalDigest, compareCodeUnits } from './canonical_json.mjs';

const tsExtensions = jsTsExtensions;
const genericCodeExtensions = new Set([
  '.sh', '.bash',
]);

const maxConstDeclLength = 200;
const skeletonSchema = 'aegis.workspace_skeleton.v1';

function compactVariableDeclaration(declaration, sourceFile) {
  const rawDecl = declaration.getText(sourceFile).trim();
  if (rawDecl.length <= maxConstDeclLength) return rawDecl;
  const nameText = declaration.name.getText(sourceFile);
  const typeText = declaration.type ? `: ${declaration.type.getText(sourceFile)}` : '';
  const initText = declaration.initializer ? declaration.initializer.getText(sourceFile).trim() : '';
  const compactInit = initText.replace(/\s+/gu, ' ');
  const previewBudget = Math.max(40, maxConstDeclLength - nameText.length - typeText.length - 24);
  const preview = compactInit.length > previewBudget
    ? `${compactInit.slice(0, previewBudget)}… /* ${initText.length} chars */`
    : compactInit;
  return `${nameText}${typeText} = ${preview}`;
}

function getLine(sourceFile, pos) {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function extractLeadingDocComment(node, sourceFile) {
  const fullText = sourceFile.text;
  const ranges = ts.getLeadingCommentRanges(fullText, node.pos);
  if (!ranges || ranges.length === 0) return undefined;
  const lastRange = ranges[ranges.length - 1];
  if (!lastRange) return undefined;
  const commentText = fullText.slice(lastRange.pos, lastRange.end).trim();
  if (commentText.startsWith('/**')) {
    return commentText.slice(0, maxDocCommentLength);
  }
  return undefined;
}

function formatPublicClassMember(member, sourceFile) {
  const isPublic = (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;
  if (!isPublic) return null;

  if (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member)) {
    const bodyStart = member.body ? member.body.getStart(sourceFile) : member.getEnd();
    return `  ${sourceFile.text.slice(member.getStart(sourceFile), bodyStart).trim()};`;
  }
  if (ts.isPropertyDeclaration(member)) {
    return `  ${member.getText(sourceFile).trim()}`;
  }
  return null;
}

function resolveClassPrefix(node) {
  const flags = ts.getCombinedModifierFlags(node);
  if ((flags & ts.ModifierFlags.Export) === 0) return 'class ';
  return (flags & ts.ModifierFlags.Default) !== 0 ? 'export default class ' : 'export class ';
}

function extractClassSignature(node, sourceFile) {
  const className = node.name?.text ?? 'AnonymousClass';
  const heritage = node.heritageClauses
    ? ` ${node.heritageClauses.map((c) => c.getText(sourceFile)).join(' ')}`
    : '';
  const memberSignatures = [];
  for (const member of node.members) {
    const formatted = formatPublicClassMember(member, sourceFile);
    if (formatted) memberSignatures.push(formatted);
  }
  const bodyText = memberSignatures.length > 0 ? `\n${memberSignatures.join('\n')}\n` : ' ';
  return `${resolveClassPrefix(node)}${className}${heritage} {${bodyText}}`.slice(0, maxSignatureLength);
}

function isFunctionInitializer(init) {
  return Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)));
}

function isExportedVariableStatement(node) {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function collectVariableStatementSymbols(node, sourceFile, text, pushSymbol) {
  const exported = isExportedVariableStatement(node);
  const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
  const keyword = isConst ? 'const' : 'let';
  const prefix = exported ? `export ${keyword} ` : `${keyword} `;

  for (const declaration of node.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name)) continue;
    const init = declaration.initializer;
    if (isFunctionInitializer(init)) {
      const fnInit = /** @type {import('typescript').ArrowFunction | import('typescript').FunctionExpression} */ (init);
      const bodyStart = fnInit.body ? fnInit.body.getStart(sourceFile) : fnInit.getEnd();
      const fnSig = text.slice(declaration.getStart(sourceFile), bodyStart).trim();
      pushSymbol({ node: declaration, kind: 'FUNCTION', name: declaration.name.text, signature: `${prefix}${fnSig}`, exported, docNode: node });
    } else {
      const rawDecl = compactVariableDeclaration(declaration, sourceFile);
      pushSymbol({ node: declaration, kind: isConst ? 'CONST' : 'VARIABLE', name: declaration.name.text, signature: `${prefix}${rawDecl}`, exported, docNode: node });
    }
  }
}

function isNamedExportDeclaration(node) {
  return ts.isExportDeclaration(node) && Boolean(node.exportClause && ts.isNamedExports(node.exportClause));
}

function collectNamedExportSymbols(node, sourceFile, pushSymbol) {
  const moduleSpec = node.moduleSpecifier ? node.moduleSpecifier.getText(sourceFile) : '';
  const suffix = moduleSpec ? ` from ${moduleSpec}` : '';
  for (const specifier of node.exportClause.elements) {
    pushSymbol({
      node,
      kind: 'CONST',
      name: specifier.name.text,
      signature: `export { ${specifier.getText(sourceFile)} }${suffix}`,
      exported: true,
      docNode: null,
    });
  }
}

function extractFunctionDeclarationSignature(node, sourceFile, text) {
  const bodyStart = node.body ? node.body.getStart(sourceFile) : node.getEnd();
  return text.slice(node.getStart(sourceFile), bodyStart).trim();
}

function extractTypeScriptSymbols(path, text) {
  const symbols = [];
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  /**
   * @param {{
   *   node: any,
   *   kind: string,
   *   name: string,
   *   signature: string,
   *   exported?: boolean,
   *   docNode?: any,
   * }} entry
   */
  function pushSymbol({ node, kind, name, signature, exported, docNode = node }) {
    const isExported = exported ?? ((ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0);
    const docComment = docNode ? extractLeadingDocComment(docNode, sourceFile) : undefined;
    symbols.push({
      path,
      name: name.slice(0, 128),
      kind,
      startLine: getLine(sourceFile, node.getStart(sourceFile)),
      endLine: getLine(sourceFile, node.getEnd()),
      exported: isExported,
      signature: signature.slice(0, maxSignatureLength),
      ...(docComment ? { docComment } : {}),
    });
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node)) {
      pushSymbol({ node, kind: 'FUNCTION', name: node.name?.text ?? 'default', signature: extractFunctionDeclarationSignature(node, sourceFile, text) });
      return;
    }
    if (ts.isInterfaceDeclaration(node)) {
      pushSymbol({ node, kind: 'INTERFACE', name: node.name.text, signature: node.getText(sourceFile).trim() });
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      pushSymbol({ node, kind: 'TYPE_ALIAS', name: node.name.text, signature: node.getText(sourceFile).trim() });
      return;
    }
    if (ts.isEnumDeclaration(node)) {
      pushSymbol({ node, kind: 'ENUM', name: node.name.text, signature: node.getText(sourceFile).trim() });
      return;
    }
    if (ts.isClassDeclaration(node)) {
      pushSymbol({ node, kind: 'CLASS', name: node.name?.text ?? 'default', signature: extractClassSignature(node, sourceFile) });
      return;
    }
    if (ts.isVariableStatement(node)) {
      collectVariableStatementSymbols(node, sourceFile, text, pushSymbol);
      return;
    }
    if (isNamedExportDeclaration(node)) {
      collectNamedExportSymbols(node, sourceFile, pushSymbol);
    }
  }

  ts.forEachChild(sourceFile, visit);
  return symbols;
}

function extractGenericSymbols(path, text) {
  const symbols = [];
  const lines = text.split('\n');

  lines.forEach((lineText, idx) => {
    const lineNum = idx + 1;
    const trimmed = lineText.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//')) return;

    // Shell function
    const shFnMatch = trimmed.match(/^(?:function\s+)?([a-zA-Z0-9_]+)\s*\(\)\s*\{/);
    if (shFnMatch) {
      symbols.push({
        path,
        name: shFnMatch[1].slice(0, 128),
        kind: 'FUNCTION',
        startLine: lineNum,
        endLine: lineNum,
        exported: true,
        signature: `${shFnMatch[1]}()`.slice(0, maxSignatureLength),
      });
      return;
    }

    // Shell constant: e.g. EXECUTAR_OPERACAO=1
    const shConstMatch = trimmed.match(/^([A-Z][A-Z0-9_]{2,})=(.*)/);
    if (shConstMatch && !trimmed.startsWith('#')) {
      symbols.push({
        path,
        name: shConstMatch[1].slice(0, 128),
        kind: 'CONST',
        startLine: lineNum,
        endLine: lineNum,
        exported: true,
        signature: `${shConstMatch[1]}=...`.slice(0, maxSignatureLength),
      });
    }
  });

  return symbols;
}

function resolveAdapterFileAst(path, text, options = {}) {
  if (options?.astAnalysis?.byPath instanceof Map) {
    return options.astAnalysis.byPath.get(path) ?? null;
  }
  return analyzeSingleFileWithAstAdapter(path, text, options);
}

function hasCustomAdapterForExt(ext, options) {
  return Boolean(options?.astAdapters && Object.hasOwn(options.astAdapters, ext));
}

export function extractFileSymbols(path, text, options = {}) {
  const ext = extname(path).toLowerCase();
  if (tsExtensions.has(ext)) {
    return loadTypeScript() ? extractTypeScriptSymbols(path, text) : [];
  }
  if (genericCodeExtensions.has(ext) && !hasCustomAdapterForExt(ext, options)) {
    return extractGenericSymbols(path, text);
  }
  const adapterEntry = resolveAdapterFileAst(path, text, options);
  return adapterEntry?.ok ? adapterEntry.symbols : [];
}

function mergeCompilerOptions(inherited, current) {
  const merged = { ...inherited, ...(current ?? {}) };
  if (inherited.paths || current?.paths) {
    merged.paths = { ...(inherited.paths ?? {}), ...(current?.paths ?? {}) };
  }
  return merged;
}

function resolveExtendedCompilerOptions(tsconfigPath, config, visited, depth) {
  if (typeof config.extends !== 'string' || !config.extends.startsWith('.')) return {};
  const rawExt = resolve(dirname(tsconfigPath), config.extends);
  const extPath = existsSync(rawExt) ? rawExt : `${rawExt}.json`;
  const parent = readTsconfigWithExtends(extPath, visited, depth + 1);
  return parent?.compilerOptions ?? {};
}

function readTsconfigWithExtends(tsconfigPath, visited = new Set(), depth = 0) {
  if (depth > 5 || visited.has(tsconfigPath) || !existsSync(tsconfigPath)) return null;
  visited.add(tsconfigPath);
  const parsed = ts.readConfigFile(tsconfigPath, (p) => readFileSync(p, 'utf8'));
  if (parsed.error || !parsed.config) return null;
  const inherited = resolveExtendedCompilerOptions(tsconfigPath, parsed.config, visited, depth);
  return { compilerOptions: mergeCompilerOptions(inherited, parsed.config.compilerOptions) };
}

/**
 * Lê baseUrl e paths brutos de tsconfig.json (incluindo `extends` relativos)
 * usando o parser JSONC oficial do TypeScript.
 */
export function readTsconfigPathOptions(tsconfigDir) {
  if (!tsconfigDir) return null;
  const tsconfigPath = resolve(tsconfigDir, 'tsconfig.json');
  if (!existsSync(tsconfigPath)) return null;
  try {
    const merged = readTsconfigWithExtends(tsconfigPath);
    if (!merged?.compilerOptions?.paths) return null;
    return {
      baseUrl: merged.compilerOptions.baseUrl ?? null,
      paths: merged.compilerOptions.paths,
    };
  } catch {
    return null;
  }
}

/**
 * Lê compilerOptions.paths + baseUrl normalizados de tsconfig.json.
 */
export function loadTsconfigPathAliases(tsconfigDir) {
  const cfg = readTsconfigPathOptions(tsconfigDir);
  if (!cfg?.paths) return [];
  const baseUrl = String(cfg.baseUrl ?? '.').replace(/^\.\//u, '').replace(/\/+$/u, '');
  const aliases = [];
  for (const [pattern, targets] of Object.entries(cfg.paths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const starIdx = pattern.indexOf('*');
    const prefix = starIdx >= 0 ? pattern.slice(0, starIdx) : pattern;
    const suffix = starIdx >= 0 ? pattern.slice(starIdx + 1) : '';
    const mappedTargets = targets
      .filter((t) => typeof t === 'string')
      .map((t) => {
        const clean = t.replace(/^\.\//u, '');
        return baseUrl && baseUrl !== '.' ? posix.join(baseUrl, clean) : clean;
      });
    if (mappedTargets.length > 0) {
      aliases.push({ prefix, suffix, hasWildcard: starIdx >= 0, targets: mappedTargets });
    }
  }
  return aliases;
}

function extractImportDeclarationEntry(stmt) {
  if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) return null;
  const names = [];
  const clause = stmt.importClause;
  if (clause?.name) names.push(clause.name.text);
  if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    for (const el of clause.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
  }
  return { specifier: stmt.moduleSpecifier.text, names };
}

function extractExportDeclarationEntry(stmt) {
  if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) return null;
  const names = [];
  if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
    for (const el of stmt.exportClause.elements) names.push((el.propertyName ?? el.name).text);
  }
  return { specifier: stmt.moduleSpecifier.text, names };
}

function extractStaticImportEntry(stmt) {
  return extractImportDeclarationEntry(stmt) ?? extractExportDeclarationEntry(stmt);
}

function extractDynamicImportSpecifier(node) {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return null;
  const firstArg = node.arguments[0];
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  if (!firstArg || (!isDynamicImport && !isRequireCall)) return null;
  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
    return firstArg.text;
  }
  return null;
}

/**
 * Extrai declarações de import/re-export estáticos e import()/require() reais via AST TypeScript
 * (ou via adaptador AST oficial para linguagens suportadas). Retorna [{ specifier, names }].
 */
export function extractAstImports(path, text, options = {}) {
  const ext = extname(path).toLowerCase();
  if (!tsExtensions.has(ext)) {
    const adapterEntry = resolveAdapterFileAst(path, text, options);
    return adapterEntry?.ok ? adapterEntry.imports : [];
  }
  if (!loadTypeScript() || !/(?:import|export|require)\b/u.test(text)) return [];
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const imports = [];

  for (const stmt of sourceFile.statements) {
    const entry = extractStaticImportEntry(stmt);
    if (entry) imports.push(entry);
  }

  function visitDynamic(node) {
    const specifier = extractDynamicImportSpecifier(node);
    if (specifier !== null) imports.push({ specifier, names: [] });
    ts.forEachChild(node, visitDynamic);
  }
  visitDynamic(sourceFile);

  return imports;
}

const testCalleeRoots = new Set(['test', 'it', 'describe', 'suite', 'context', 't', 'ctx']);
const assertionHelperPattern = /^(?:assert|expect|verify|check)[A-Z_]/u;
const twoArgAssertMethods = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
  'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual', 'match', 'doesNotMatch',
]);
const positiveExpectEqualMatchers = new Set(['toBe', 'toEqual', 'toStrictEqual']);
const positiveAssertEqualMethods = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual']);

const isEmptyCallback = (fn) => !fn || ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isBlock(fn.body) && fn.body.statements.length === 0);
const isFalsyInit = (n) => n.kind === ts.SyntaxKind.FalseKeyword || n.kind === ts.SyntaxKind.NullKeyword
  || (ts.isIdentifier(n) && n.text === 'undefined')
  || (ts.isNumericLiteral(n) && n.text === '0')
  || (ts.isStringLiteral(n) && n.text.length === 0);

function isTestOnlyAccess(node) {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'only') return false;
  let base = node.expression;
  while (ts.isPropertyAccessExpression(base)) base = base.expression;
  return ts.isIdentifier(base) && testCalleeRoots.has(base.text);
}

function hasOnlyOption(obj) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
  return obj.properties.some((p) => (
    (ts.isShorthandPropertyAssignment(p) && p.name.text === 'only')
    || (ts.isPropertyAssignment(p) && ((ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'only') && !isFalsyInit(p.initializer))
  ));
}

let unaryLiteralOperatorsCache = null;
function unaryLiteralOperators() {
  unaryLiteralOperatorsCache ??= new Set([
    ts.SyntaxKind.MinusToken,
    ts.SyntaxKind.PlusToken,
    ts.SyntaxKind.ExclamationToken,
  ]);
  return unaryLiteralOperatorsCache;
}

function isPrimitiveLiteralNode(n) {
  return ts.isLiteralExpression(n)
    || n.kind === ts.SyntaxKind.TrueKeyword
    || n.kind === ts.SyntaxKind.FalseKeyword
    || n.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(n) && n.text === 'undefined');
}

function isPureLiteral(raw) {
  let n = raw;
  while (n && ts.isParenthesizedExpression(n)) n = n.expression;
  if (!n) return false;
  if (ts.isPrefixUnaryExpression(n) && unaryLiteralOperators().has(n.operator)) {
    return isPureLiteral(n.operand);
  }
  if (isPrimitiveLiteralNode(n)) return true;
  if (ts.isArrayLiteralExpression(n)) return n.elements.every(isPureLiteral);
  if (ts.isObjectLiteralExpression(n)) return n.properties.every((p) => ts.isPropertyAssignment(p) && isPureLiteral(p.initializer));
  return false;
}

function pureRefKey(raw) {
  let n = raw;
  while (n && ts.isParenthesizedExpression(n)) n = n.expression;
  if (!n) return null;
  if (ts.isIdentifier(n)) return n.text;
  if (n.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(n) && !n.questionDotToken) {
    const base = pureRefKey(n.expression);
    return base ? `${base}.${n.name.text}` : null;
  }
  return null;
}

function isSamePureRef(left, right) {
  const leftKey = pureRefKey(left);
  return leftKey !== null && leftKey === pureRefKey(right);
}

const directTestCallees = new Set(['test', 'it', 'describe']);

function resolveTestCallee(expr) {
  if (ts.isPropertyAccessExpression(expr) && (expr.name.text === 'skip' || expr.name.text === 'todo')) {
    return { kind: 'skipped', callee: null };
  }
  if (ts.isIdentifier(expr) && directTestCallees.has(expr.text)) {
    return { kind: expr.text === 'describe' ? 'describe' : 'test', callee: expr.text };
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.name.text === 'test') {
    return { kind: 'test', callee: 't.test' };
  }
  return null;
}

function isStringLikeLiteral(node) {
  return Boolean(node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)));
}

function parseTestCallArguments(args) {
  const [a0, a1, a2] = args;
  const title = isStringLikeLiteral(a0) ? a0.text : null;
  if (a0 && ts.isObjectLiteralExpression(a0)) {
    return { title, optionsArg: a0, callbackArg: a1 ?? null };
  }
  if (a2 && a1 && ts.isObjectLiteralExpression(a1)) {
    return { title, optionsArg: a1, callbackArg: a2 };
  }
  const callbackArg = a1 && !ts.isObjectLiteralExpression(a1) ? a1 : null;
  return { title, optionsArg: null, callbackArg };
}

function getTestCallMeta(node) {
  if (!ts.isCallExpression(node)) return null;
  const target = resolveTestCallee(node.expression);
  if (!target) return null;
  if (target.kind === 'skipped') return { kind: 'skipped' };
  const { title, optionsArg, callbackArg } = parseTestCallArguments(node.arguments);
  return { kind: target.kind, callee: target.callee, title, optionsArg, callbackArg };
}

function classifyDirectAssertionIdentifier(expr, args) {
  if (expr.text === 'assert') return args.length >= 1 && isPureLiteral(args[0]) ? 'tautology' : 'ok';
  return (expr.text === 'should' || assertionHelperPattern.test(expr.text)) ? 'ok' : null;
}

function isExpectCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'expect';
}

function classifyExpectMatcherCall(subj, method, args, hasChainModifier) {
  if (subj && isPureLiteral(subj) && (args.length === 0 || isPureLiteral(args[0]))) return 'tautology';
  if (!hasChainModifier && positiveExpectEqualMatchers.has(method) && subj && args.length >= 1 && isSamePureRef(subj, args[0])) {
    return 'tautology';
  }
  return 'ok';
}

function classifyExpectOrShouldChain(obj, method, args) {
  if (ts.isIdentifier(obj) && obj.text === 'expect' && (method === 'assertions' || method === 'hasAssertions')) {
    return 'ok';
  }
  let cur = obj;
  let hasChainModifier = false;
  while (ts.isPropertyAccessExpression(cur)) {
    if (cur.name.text === 'should') return 'ok';
    hasChainModifier = true;
    cur = cur.expression;
  }
  if (isExpectCall(cur)) {
    return classifyExpectMatcherCall(cur.arguments[0], method, args, hasChainModifier);
  }
  return ts.isIdentifier(cur) && cur.text === 'should' ? 'ok' : null;
}

function isAssertReceiver(obj) {
  return (ts.isIdentifier(obj) && obj.text === 'assert')
    || (ts.isPropertyAccessExpression(obj) && obj.name.text === 'assert');
}

function classifyTwoArgAssertCall(method, args) {
  if (args.length >= 2 && isPureLiteral(args[0]) && isPureLiteral(args[1])) return 'tautology';
  if (positiveAssertEqualMethods.has(method) && args.length >= 2 && isSamePureRef(args[0], args[1])) return 'tautology';
  return 'ok';
}

function classifyAssertMemberCall(obj, method, args) {
  if (!isAssertReceiver(obj)) return null;
  if (method === 'fail') return 'ok';
  if (method === 'ok') return args.length >= 1 && isPureLiteral(args[0]) ? 'tautology' : 'ok';
  if (twoArgAssertMethods.has(method)) return classifyTwoArgAssertCall(method, args);
  return 'ok';
}

function classifyAssertionCall(node) {
  const { expression: expr, arguments: args } = node;
  if (ts.isIdentifier(expr)) return classifyDirectAssertionIdentifier(expr, args);
  if (!ts.isPropertyAccessExpression(expr)) return null;

  const method = expr.name.text;
  const obj = expr.expression;
  const chainResult = classifyExpectOrShouldChain(obj, method, args);
  if (chainResult) return chainResult;
  const assertResult = classifyAssertMemberCall(obj, method, args);
  if (assertResult) return assertResult;
  if (method === 'assert' || method === 'throws' || method === 'rejects' || assertionHelperPattern.test(method)) return 'ok';
  return null;
}

/**
 * Inspeciona um arquivo de teste via AST TypeScript ou adaptador AST oficial (ex.: Python):
 * 1. Bloqueio universal de `.only`, `{ only: true }` / `{ only }` shorthand e `@pytest.mark.only`.
 * 2. Bloqueio de testes ocos e tautologias bilaterais de literais puros/mesma referência.
 */
export function inspectTestFileAssertions(path, text, options = {}) {
  const onlyViolations = [];
  const assertionViolations = [];
  if (!tsExtensions.has(extname(path).toLowerCase())) {
    const adapterEntry = resolveAdapterFileAst(path, text, options);
    if (adapterEntry?.ok && adapterEntry.testAnalysis) {
      return {
        onlyViolations: [...adapterEntry.testAnalysis.onlyViolations],
        assertionViolations: [...adapterEntry.testAnalysis.assertionViolations],
      };
    }
    return { onlyViolations, assertionViolations };
  }
  if (!loadTypeScript()) return { onlyViolations, assertionViolations };
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  function inspectCallback(fn, label, startLine) {
    if (isEmptyCallback(fn)) {
      assertionViolations.push(`teste vazio sem asserções ('${label}') em ${path}:L${startLine}`);
      return;
    }
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return;
    let hasSubtests = false;
    let validCount = 0;
    let tautologyCount = 0;
    const scan = (n) => {
      if (ts.isCallExpression(n)) {
        if (getTestCallMeta(n)?.callee === 't.test') { hasSubtests = true; return; }
        const kind = classifyAssertionCall(n);
        if (kind === 'tautology') {
          tautologyCount += 1;
          assertionViolations.push(`tautologia bilateral (${n.getText(sf).replace(/\s+/gu, ' ').slice(0, 60)}) em ${path}:L${getLine(sf, n.getStart(sf))}`);
        } else if (kind === 'ok') {
          validCount += 1;
        }
      }
      ts.forEachChild(n, scan);
    };
    scan(fn.body);
    if (!hasSubtests && validCount === 0 && tautologyCount === 0) {
      assertionViolations.push(`teste sem asserção reconhecível ('${label}') em ${path}:L${startLine}`);
    }
  }

  const visit = (n) => {
    if (isTestOnlyAccess(n)) onlyViolations.push(`uso de '.only' proibido em ${path}:L${getLine(sf, n.getStart(sf))}`);
    const meta = getTestCallMeta(n);
    if (meta && meta.kind !== 'skipped') {
      if (hasOnlyOption(meta.optionsArg)) onlyViolations.push(`opção '{ only }' proibida em ${path}:L${getLine(sf, n.getStart(sf))}`);
      if (meta.kind === 'test' && meta.callbackArg) inspectCallback(meta.callbackArg, meta.title ?? meta.callee, getLine(sf, n.getStart(sf)));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { onlyViolations, assertionViolations };
}

/**
 * Extrator AST enxuto de fallback para runners customizados sem relatório JSON estruturado.
 */
export function extractActiveTestCases(path, text, options = {}) {
  if (!tsExtensions.has(extname(path).toLowerCase())) {
    const adapterEntry = resolveAdapterFileAst(path, text, options);
    if (adapterEntry?.ok && adapterEntry.testAnalysis) {
      const titles = [...adapterEntry.testAnalysis.activeTitles];
      return { caseCount: titles.length, titles };
    }
    return { caseCount: 0, titles: [] };
  }
  if (!loadTypeScript()) return { caseCount: 0, titles: [] };
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const titles = [];
  const visit = (n) => {
    const meta = getTestCallMeta(n);
    if (meta?.kind === 'skipped') return;
    if (meta?.kind === 'test' && meta.title && meta.callbackArg && !isEmptyCallback(meta.callbackArg)) titles.push(meta.title);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { caseCount: titles.length, titles };
}

function extractLexicalIdentifierLines(text) {
  const byName = new Map();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    for (const m of lines[i].matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{3,})\b/gu)) {
      const name = m[1];
      if (!byName.has(name)) byName.set(name, []);
      const list = byName.get(name);
      if (list[list.length - 1] !== i + 1) list.push(i + 1);
    }
  }
  return byName;
}

/**
 * Coleta linhas onde cada identificador aparece como nó Identifier real na AST
 * (ignora comentários e strings literais).
 */
export function extractAstIdentifierLines(path, text, options = {}) {
  const ext = extname(path).toLowerCase();
  if (!tsExtensions.has(ext)) {
    const adapterEntry = resolveAdapterFileAst(path, text, options);
    if (adapterEntry) {
      return adapterEntry.ok ? adapterEntry.identifiers : new Map();
    }
    return extractLexicalIdentifierLines(text);
  }
  if (!loadTypeScript()) return extractLexicalIdentifierLines(text);

  const byName = new Map();
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isIdentifier(node) && node.text.length >= 4) {
      const line = getLine(sourceFile, node.getStart(sourceFile));
      if (!byName.has(node.text)) byName.set(node.text, []);
      const list = byName.get(node.text);
      if (list[list.length - 1] !== line) list.push(line);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return byName;
}

/**
 * Extrai todos os comentários reais JS/TS via parser oficial TypeScript,
 * ignorando strings, template literals multi-linha e regex literals.
 */
export function extractJsTsComments(path, text) {
  if (!tsExtensions.has(extname(path).toLowerCase()) || !loadTypeScript()) return [];
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const seenLeading = new Set();
  const seenTrailing = new Set();
  const byPos = new Map();

  const record = (ranges) => {
    if (!ranges) return;
    for (const r of ranges) {
      if (byPos.has(r.pos)) continue;
      byPos.set(r.pos, {
        kind: r.kind === ts.SyntaxKind.MultiLineCommentTrivia ? 'block' : 'line',
        text: text.slice(r.pos, r.end),
        startLine: getLine(sf, r.pos),
        endLine: getLine(sf, Math.max(r.pos, r.end - 1)),
      });
    }
  };

  const visit = (node) => {
    if (!seenLeading.has(node.pos)) {
      seenLeading.add(node.pos);
      record(ts.getLeadingCommentRanges(text, node.pos));
    }
    if (!seenTrailing.has(node.end)) {
      seenTrailing.add(node.end);
      record(ts.getTrailingCommentRanges(text, node.end));
    }
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);

  return [...byPos.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
}

export function buildWorkspaceSkeleton(sourceRecords, options = {}) {
  const astAnalysis = options?.astAnalysis ?? analyzeFilesWithAstAdapters(sourceRecords, options);
  const batchOptions = { ...options, astAnalysis };
  const allSymbols = [];

  for (const { path, text } of sourceRecords) {
    const fileSymbols = extractFileSymbols(path, text, batchOptions);
    allSymbols.push(...fileSymbols);
  }

  // Deterministic sorting: by path, then startLine, then name
  allSymbols.sort((left, right) =>
    compareCodeUnits(left.path, right.path)
    || left.startLine - right.startLine
    || compareCodeUnits(left.name, right.name)
  );

  const unsigned = {
    schema: skeletonSchema,
    symbolCount: allSymbols.length,
    symbols: allSymbols,
  };

  return {
    ...unsigned,
    digest: canonicalDigest(unsigned),
  };
}

const structuralRuleSpecs = [
  {
    id: 'empty_catch',
    label: 'catch vazio / .catch(() => {})',
    intentRe: /(?:`catch`|\bcatch\b[^\n]{0,30}(?:vazi[oa]s?|empt(?:y|ies)|silenc|no-?op)|(?:vazi[oa]s?|empt(?:y|ies)|silenc)[^\n]{0,30}\bcatch\b)/iu,
    exts: tsExtensions,
    prefilter: (text) => text.includes('catch'),
    scanAst(sf) {
      const lines = new Set();
      const visit = (node) => {
        if (ts.isCatchClause(node) && node.block.statements.length === 0) {
          lines.add(getLine(sf, node.getStart(sf)));
        } else if (
          ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === 'catch'
          && node.arguments.length >= 1
          && isEmptyCallback(node.arguments[0])
        ) {
          lines.add(getLine(sf, node.getStart(sf)));
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return [...lines].sort((a, b) => a - b);
    },
  },
  {
    id: 'explicit_any',
    label: 'any explícito',
    intentRe: /(?:`any`|no-explicit-any|\b(?:todos\s+os|catalogar|corrigir|remover|eliminar|banir|substituir|tipagem|zero)\b[^\n]{0,30}\bany\b|\bany\b[^\n]{0,25}\b(?:cr[ií]tic|expl[ií]cit|projeto|produ[cç][aã]o|testes?))/iu,
    exts: new Set(['.ts', '.tsx', '.mts', '.cts']),
    prefilter: (text) => /\bany\b/u.test(text),
    scanAst(sf) {
      const lines = new Set();
      const visit = (node) => {
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
          lines.add(getLine(sf, node.getStart(sf)));
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return [...lines].sort((a, b) => a - b);
    },
  },
  {
    id: 'unsafe_html',
    label: 'sinks HTML inseguros',
    intentRe: /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment)\b/u,
    exts: tsExtensions,
    prefilter: (text) => /(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment)/u.test(text),
    scanAst(sf) {
      const sinks = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'createContextualFragment']);
      const lines = new Set();
      const visit = (node) => {
        if (ts.isPropertyAccessExpression(node) && sinks.has(node.name.text)) {
          lines.add(getLine(sf, node.getStart(sf)));
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return [...lines].sort((a, b) => a - b);
    },
  },
  {
    id: 'nondeterministic_time',
    label: 'Date.now() / new Date()',
    intentRe: /(?:Date\.now\(\s*\)|new\s+Date\(\s*\))/u,
    exts: tsExtensions,
    prefilter: (text) => text.includes('Date'),
    scanAst(sf) {
      const lines = new Set();
      const visit = (node) => {
        if (
          ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          && ts.isIdentifier(node.expression.expression)
          && node.expression.expression.text === 'Date'
          && node.expression.name.text === 'now'
        ) {
          lines.add(getLine(sf, node.getStart(sf)));
        } else if (
          ts.isNewExpression(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === 'Date'
          && (!node.arguments || node.arguments.length === 0)
        ) {
          lines.add(getLine(sf, node.getStart(sf)));
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return [...lines].sort((a, b) => a - b);
    },
  },
];

function scanStructuralSpec({ spec, observedTextPaths, sourceBytesByPath, isTestPath, isProtectedPath }) {
  const production = [];
  const tests = [];
  const protectedHits = [];
  let totalHits = 0;

  for (const filePath of observedTextPaths) {
    if (!spec.exts.has(extname(filePath).toLowerCase())) continue;
    const rawBytes = sourceBytesByPath.get(filePath);
    if (!rawBytes) continue;
    const text = Buffer.from(rawBytes).toString('utf8');
    if (!spec.prefilter(text)) continue;

    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const hitLines = spec.scanAst(sf);
    if (hitLines.length === 0) continue;

    totalHits += hitLines.length;
    const entry = { path: filePath, lineCount: text.split('\n').length, lines: hitLines };
    if (isProtectedPath(filePath)) protectedHits.push(entry);
    else if (isTestPath(filePath)) tests.push(entry);
    else production.push(entry);
  }

  return { id: spec.id, label: spec.label, totalHits, production, tests, protected: protectedHits };
}

/**
 * Varredura AST estrutural acionada apenas quando a demanda cita padrões transversais
 * (ex.: catch vazio, any explícito, innerHTML, Date.now()). Ignora comentários e strings.
 * @param {{
 *   intent: string,
 *   observedTextPaths: string[],
 *   sourceBytesByPath: Map<string, Uint8Array> | null | undefined,
 *   isTestPath?: (filePath: string) => boolean,
 *   isProtectedPath?: (filePath: string) => boolean,
 * }} options
 */
export function scanStructuralIntentMatches({
  intent,
  observedTextPaths,
  sourceBytesByPath,
  isTestPath = () => false,
  isProtectedPath = () => false,
}) {
  if (typeof intent !== 'string' || !intent.trim() || !sourceBytesByPath) return [];
  const activeSpecs = structuralRuleSpecs.filter((spec) => spec.intentRe.test(intent));
  if (activeSpecs.length === 0) return [];
  return activeSpecs.map((spec) => scanStructuralSpec({
    spec, observedTextPaths, sourceBytesByPath, isTestPath, isProtectedPath,
  }));
}
