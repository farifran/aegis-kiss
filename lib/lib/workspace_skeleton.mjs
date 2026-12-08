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
import ts from 'typescript';
import { canonicalDigest, compareCodeUnits } from './canonical_json.mjs';

const tsExtensions = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
]);
const genericCodeExtensions = new Set([
  '.py', '.sh', '.bash',
]);

const maxSignatureLength = 4096;
const maxConstDeclLength = 200;
const maxDocCommentLength = 1024;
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

function extractClassSignature(node, sourceFile) {
  const className = node.name?.text ?? 'AnonymousClass';
  const heritage = node.heritageClauses
    ? ` ${node.heritageClauses.map((c) => c.getText(sourceFile)).join(' ')}`
    : '';
  const memberSignatures = [];

  for (const member of node.members) {
    const isPublic = (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;
    if (!isPublic) continue;

    if (ts.isConstructorDeclaration(member)) {
      const bodyStart = member.body ? member.body.getStart(sourceFile) : member.getEnd();
      const ctorSig = sourceFile.text.slice(member.getStart(sourceFile), bodyStart).trim();
      memberSignatures.push(`  ${ctorSig};`);
    } else if (ts.isMethodDeclaration(member)) {
      const bodyStart = member.body ? member.body.getStart(sourceFile) : member.getEnd();
      const methodSig = sourceFile.text.slice(member.getStart(sourceFile), bodyStart).trim();
      memberSignatures.push(`  ${methodSig};`);
    } else if (ts.isPropertyDeclaration(member)) {
      const propSig = member.getText(sourceFile).trim();
      memberSignatures.push(`  ${propSig}`);
    }
  }

  const isExported = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
  const isDefault = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default) !== 0;
  const prefix = isExported ? (isDefault ? 'export default class ' : 'export class ') : 'class ';
  const bodyText = memberSignatures.length > 0 ? `\n${memberSignatures.join('\n')}\n` : ' ';
  return `${prefix}${className}${heritage} {${bodyText}}`.slice(0, maxSignatureLength);
}

function extractTypeScriptSymbols(path, text) {
  const symbols = [];
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

  function pushSymbol(node, kind, name, signature, {
    exported = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0,
    docNode = node,
  } = {}) {
    const docComment = docNode ? extractLeadingDocComment(docNode, sourceFile) : undefined;
    symbols.push({
      path,
      name: name.slice(0, 128),
      kind,
      startLine: getLine(sourceFile, node.getStart(sourceFile)),
      endLine: getLine(sourceFile, node.getEnd()),
      exported,
      signature: signature.slice(0, maxSignatureLength),
      ...(docComment ? { docComment } : {}),
    });
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node)) {
      const bodyStart = node.body ? node.body.getStart(sourceFile) : node.getEnd();
      const sig = text.slice(node.getStart(sourceFile), bodyStart).trim();
      pushSymbol(node, 'FUNCTION', node.name?.text ?? 'default', sig);
      return;
    }

    if (ts.isInterfaceDeclaration(node)) {
      pushSymbol(node, 'INTERFACE', node.name.text, node.getText(sourceFile).trim());
      return;
    }

    if (ts.isTypeAliasDeclaration(node)) {
      pushSymbol(node, 'TYPE_ALIAS', node.name.text, node.getText(sourceFile).trim());
      return;
    }

    if (ts.isEnumDeclaration(node)) {
      pushSymbol(node, 'ENUM', node.name.text, node.getText(sourceFile).trim());
      return;
    }

    if (ts.isClassDeclaration(node)) {
      pushSymbol(node, 'CLASS', node.name?.text ?? 'default', extractClassSignature(node, sourceFile));
      return;
    }

    if (ts.isVariableStatement(node)) {
      const exported = (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)
        ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const prefix = exported ? `export ${isConst ? 'const' : 'let'} ` : `${isConst ? 'const' : 'let'} `;

      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) continue;
        const isArrowOrFn = declaration.initializer
          && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer));
        if (isArrowOrFn) {
          const bodyStart = declaration.initializer.body ? declaration.initializer.body.getStart(sourceFile) : declaration.initializer.getEnd();
          const fnSig = text.slice(declaration.getStart(sourceFile), bodyStart).trim();
          pushSymbol(declaration, 'FUNCTION', declaration.name.text, `${prefix}${fnSig}`, { exported, docNode: node });
        } else {
          const rawDecl = compactVariableDeclaration(declaration, sourceFile);
          pushSymbol(declaration, isConst ? 'CONST' : 'VARIABLE', declaration.name.text, `${prefix}${rawDecl}`, { exported, docNode: node });
        }
      }
      return;
    }

    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      const moduleSpec = node.moduleSpecifier ? node.moduleSpecifier.getText(sourceFile) : '';
      for (const specifier of node.exportClause.elements) {
        const sig = `export { ${specifier.getText(sourceFile)} }${moduleSpec ? ` from ${moduleSpec}` : ''}`;
        pushSymbol(node, 'CONST', specifier.name.text, sig, { exported: true, docNode: null });
      }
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
    const isTopLevel = lineText.length > 0 && lineText[0] !== ' ' && lineText[0] !== '\t';
    const trimmed = lineText.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('//')) return;

    if (isTopLevel) {
      // Python function
      const pyFnMatch = trimmed.match(/^(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\((.*?)\)(?:\s*->\s*[^:]+)?:/);
      if (pyFnMatch) {
        symbols.push({
          path,
          name: pyFnMatch[1].slice(0, 128),
          kind: 'FUNCTION',
          startLine: lineNum,
          endLine: lineNum,
          exported: !pyFnMatch[1].startsWith('_'),
          signature: trimmed.slice(0, maxSignatureLength),
        });
        return;
      }

      // Python class
      const pyClassMatch = trimmed.match(/^class\s+([a-zA-Z0-9_]+)(?:\(.*?\))?:/);
      if (pyClassMatch) {
        symbols.push({
          path,
          name: pyClassMatch[1].slice(0, 128),
          kind: 'CLASS',
          startLine: lineNum,
          endLine: lineNum,
          exported: !pyClassMatch[1].startsWith('_'),
          signature: trimmed.slice(0, maxSignatureLength),
        });
        return;
      }
    }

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

    // Shell/generic constant: e.g. EXECUTAR_OPERACAO=1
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

export function extractFileSymbols(path, text) {
  const ext = extname(path).toLowerCase();
  if (tsExtensions.has(ext)) {
    return extractTypeScriptSymbols(path, text);
  }
  if (genericCodeExtensions.has(ext)) {
    return extractGenericSymbols(path, text);
  }
  return [];
}

function readTsconfigWithExtends(tsconfigPath, visited = new Set(), depth = 0) {
  if (depth > 5 || visited.has(tsconfigPath) || !existsSync(tsconfigPath)) return null;
  visited.add(tsconfigPath);
  const parsed = ts.readConfigFile(tsconfigPath, (p) => readFileSync(p, 'utf8'));
  if (parsed.error || !parsed.config) return null;
  const config = parsed.config;
  let inherited = {};
  if (typeof config.extends === 'string' && config.extends.startsWith('.')) {
    const rawExt = resolve(dirname(tsconfigPath), config.extends);
    const extPath = existsSync(rawExt) ? rawExt : `${rawExt}.json`;
    const parent = readTsconfigWithExtends(extPath, visited, depth + 1);
    if (parent?.compilerOptions) inherited = parent.compilerOptions;
  }
  return {
    compilerOptions: {
      ...inherited,
      ...(config.compilerOptions ?? {}),
      ...(inherited.paths || config.compilerOptions?.paths
        ? { paths: { ...(inherited.paths ?? {}), ...(config.compilerOptions?.paths ?? {}) } }
        : {}),
    },
  };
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

/**
 * Extrai declarações de import/re-export estáticos e import()/require() reais via AST TypeScript
 * (sem regex sobre comentários/strings). Retorna [{ specifier, names }].
 */
export function extractAstImports(path, text) {
  const ext = extname(path).toLowerCase();
  if (!tsExtensions.has(ext) || !/(?:import|export|require)\b/u.test(text)) return [];
  const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const imports = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const names = [];
      const clause = stmt.importClause;
      if (clause?.name) names.push(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          names.push((el.propertyName ?? el.name).text);
        }
      }
      imports.push({ specifier, names });
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text;
      const names = [];
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          names.push((el.propertyName ?? el.name).text);
        }
      }
      imports.push({ specifier, names });
    }
  }

  function visitDynamic(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (firstArg && (isDynamicImport || isRequireCall) && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
        imports.push({ specifier: firstArg.text, names: [] });
      }
    }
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

function isPureLiteral(raw) {
  let n = raw;
  while (n && ts.isParenthesizedExpression(n)) n = n.expression;
  if (!n) return false;
  if (ts.isPrefixUnaryExpression(n) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.ExclamationToken].includes(n.operator)) {
    return isPureLiteral(n.operand);
  }
  if (ts.isLiteralExpression(n) || n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword
    || n.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(n) && n.text === 'undefined')) return true;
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

function getTestCallMeta(node) {
  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;
  if (ts.isPropertyAccessExpression(expr) && (expr.name.text === 'skip' || expr.name.text === 'todo')) return { kind: 'skipped' };
  const isDirect = ts.isIdentifier(expr) && (expr.text === 'test' || expr.text === 'it' || expr.text === 'describe');
  const isSubtest = ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) && expr.name.text === 'test';
  if (!isDirect && !isSubtest) return null;

  const [a0, a1, a2] = node.arguments;
  const firstIsObj = Boolean(a0 && ts.isObjectLiteralExpression(a0));
  const title = a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) ? a0.text : null;
  const optionsArg = firstIsObj ? a0 : (a2 && a1 && ts.isObjectLiteralExpression(a1) ? a1 : null);
  const callbackArg = firstIsObj ? (a1 ?? null) : (optionsArg ? a2 : (a1 && !ts.isObjectLiteralExpression(a1) ? a1 : null));
  const callee = isDirect ? expr.text : 't.test';
  return { kind: callee === 'describe' ? 'describe' : 'test', callee, title, optionsArg, callbackArg };
}

function classifyAssertionCall(node) {
  const { expression: expr, arguments: args } = node;
  if (ts.isIdentifier(expr)) {
    if (expr.text === 'assert') return args.length >= 1 && isPureLiteral(args[0]) ? 'tautology' : 'ok';
    return (expr.text === 'should' || assertionHelperPattern.test(expr.text)) ? 'ok' : null;
  }
  if (!ts.isPropertyAccessExpression(expr)) return null;

  const method = expr.name.text;
  const obj = expr.expression;
  if (ts.isIdentifier(obj) && obj.text === 'expect' && (method === 'assertions' || method === 'hasAssertions')) return 'ok';

  // Cadeia expect(subj)...matcher(expected?) ou *.should.*(...)
  let cur = obj;
  let hasChainModifier = false;
  while (ts.isPropertyAccessExpression(cur)) {
    if (cur.name.text === 'should') return 'ok';
    hasChainModifier = true;
    cur = cur.expression;
  }
  if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === 'expect') {
    const subj = cur.arguments[0];
    if (subj && isPureLiteral(subj) && (args.length === 0 || isPureLiteral(args[0]))) return 'tautology';
    if (!hasChainModifier && positiveExpectEqualMatchers.has(method) && subj && args.length >= 1 && isSamePureRef(subj, args[0])) {
      return 'tautology';
    }
    return 'ok';
  }
  if (ts.isIdentifier(cur) && cur.text === 'should') return 'ok';

  // assert.<m>(...) / t.assert.<m>(...)
  if ((ts.isIdentifier(obj) && obj.text === 'assert') || (ts.isPropertyAccessExpression(obj) && obj.name.text === 'assert')) {
    if (method === 'fail') return 'ok';
    if (method === 'ok') return args.length >= 1 && isPureLiteral(args[0]) ? 'tautology' : 'ok';
    if (twoArgAssertMethods.has(method)) {
      if (args.length >= 2 && isPureLiteral(args[0]) && isPureLiteral(args[1])) return 'tautology';
      if (positiveAssertEqualMethods.has(method) && args.length >= 2 && isSamePureRef(args[0], args[1])) return 'tautology';
      return 'ok';
    }
    return 'ok';
  }
  if (method === 'assert' || method === 'throws' || method === 'rejects' || assertionHelperPattern.test(method)) return 'ok';
  return null;
}

/**
 * Inspeciona um arquivo de teste via AST TypeScript:
 * 1. Bloqueio universal de `.only` e `{ only: true }` / `{ only }` shorthand (Node, Jest, Vitest).
 * 2. Bloqueio de testes ocos e tautologias bilaterais de literais puros em `test`/`it`/`t.test`.
 */
export function inspectTestFileAssertions(path, text) {
  const onlyViolations = [];
  const assertionViolations = [];
  if (!tsExtensions.has(extname(path).toLowerCase())) return { onlyViolations, assertionViolations };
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
export function extractActiveTestCases(path, text) {
  if (!tsExtensions.has(extname(path).toLowerCase())) return { caseCount: 0, titles: [] };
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

/**
 * Coleta linhas onde cada identificador aparece como nó Identifier real na AST
 * (ignora comentários e strings literais).
 */
export function extractAstIdentifierLines(path, text) {
  const byName = new Map();
  const ext = extname(path).toLowerCase();
  if (!tsExtensions.has(ext)) {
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
  if (!tsExtensions.has(extname(path).toLowerCase())) return [];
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

export function buildWorkspaceSkeleton(sourceRecords) {
  const allSymbols = [];

  for (const { path, text } of sourceRecords) {
    const fileSymbols = extractFileSymbols(path, text);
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

  const results = [];
  for (const spec of activeSpecs) {
    const production = [];
    const tests = [];
    const protectedHits = [];
    let totalHits = 0;

    for (const filePath of observedTextPaths) {
      const ext = extname(filePath).toLowerCase();
      if (!spec.exts.has(ext)) continue;
      const rawBytes = sourceBytesByPath.get(filePath);
      if (!rawBytes) continue;
      const text = Buffer.from(rawBytes).toString('utf8');
      if (!spec.prefilter(text)) continue;

      const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
      const hitLines = spec.scanAst(sf);
      if (hitLines.length === 0) continue;

      totalHits += hitLines.length;
      const lineCount = text.split('\n').length;
      const entry = { path: filePath, lineCount, lines: hitLines };
      if (isProtectedPath(filePath)) protectedHits.push(entry);
      else if (isTestPath(filePath)) tests.push(entry);
      else production.push(entry);
    }

    results.push({
      id: spec.id,
      label: spec.label,
      totalHits,
      production,
      tests,
      protected: protectedHits,
    });
  }
  return results;
}
