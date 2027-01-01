// Call-site and usage inference for remaining explicit `any` (2027-01-01).
// Lane: types come from how values are used and from every call site —
// argument unions for parameters, property reads/writes for structural
// helpers, return statements for return types. Not the contextual-type
// ladder. Programs/language services are built once and reused; candidates
// are validated in memory; lint + tsc + suite run once at the end.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { writeFileAtomicSafeSync } from './safe_fs.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const TYPE_PRINT_LIMIT = 180;
const STEP_TIMEOUT_MS = 120_000;
const SUITE_TIMEOUT_MS = 600_000;
export const CALLSITE_TIMEBOX_MS = 90_000;
const ROBOT_MS_PER_WARNING = 12_000;
export const END_TO_END_BUDGET_MS = 840_000;

export function rangesOverlap(a, b) {
  if (!a || !b) return false;
  if (![a.start, a.end, b.start, b.end].every(Number.isFinite)) return false;
  return a.start < b.end && b.start < a.end;
}

export function isDiscardedTypeText(text) {
  if (typeof text !== 'string') return true;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.length > TYPE_PRINT_LIMIT) return true;
  if (/^(any|unknown|never|object|undefined|null|void|\{\}|error|intrinsic)$/i.test(t)) return true;
  if (/\bany\b/.test(t) || /\berror\b/.test(t)) return true;
  if (t.includes('...') || t.includes('import(')) return true;
  return false;
}

export function projectEndToEndMs(deterministicMs, remainingWarnings) {
  const det = Number.isFinite(deterministicMs) && deterministicMs > 0 ? deterministicMs : 0;
  const left = Number.isFinite(remainingWarnings) && remainingWarnings > 0 ? remainingWarnings : 0;
  return Math.round(det + left * ROBOT_MS_PER_WARNING);
}

function loadTsForRoot(root) {
  if (typeof root === 'string' && root) {
    try {
      const req = createRequire(resolve(root, 'package.json'));
      return req('typescript');
    } catch {
      // Target has no local typescript: fall back to the harness copy.
    }
  }
  return loadTypeScript();
}

function isInsideRoot(root, absPath) {
  const rel = relative(root, absPath);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function listTsconfigPaths(root) {
  const names = [];
  let entries = [];
  try { entries = readdirSync(root); } catch { return names; }
  for (const name of entries.sort()) {
    if (!/^tsconfig.*\.json$/i.test(name)) continue;
    const abs = resolve(root, name);
    try { if (statSync(abs).isFile()) names.push(abs); } catch { /* skip unreadable */ }
  }
  return names;
}

function readJson(ts, absPath) {
  const raw = ts.readConfigFile(absPath, ts.sys.readFile);
  if (raw.error) return null;
  return raw.config ?? null;
}

function orderedConfigs(root) {
  const configs = listTsconfigPaths(root);
  const preferred = ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json'];
  return [
    ...preferred.map((n) => resolve(root, n)).filter((p) => configs.includes(p)),
    ...configs.filter((p) => !preferred.includes(p.slice(root.length + 1))),
  ];
}

function classifyAny(ts, node) {
  const p = node.parent;
  if (!p) return 'other';
  if ((ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)) && p.type === node) return 'cast';
  if (ts.isArrayTypeNode(p) && p.elementType === node) return 'array';
  if (ts.isParameter(p) && p.type === node) return 'param';
  if (ts.isVariableDeclaration(p) && p.type === node) return 'var';
  if (ts.isPropertyDeclaration(p) && p.type === node) return 'prop';
  if (ts.isPropertySignature(p) && p.type === node) return 'prop';
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isArrowFunction(p)
    || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isFunctionTypeNode(p)
    || ts.isCallSignatureDeclaration(p) || ts.isConstructorTypeNode(p)) && p.type === node) return 'return';
  if (ts.isTypeAliasDeclaration(p) && p.type === node) return 'alias';
  if (ts.isTypeReferenceNode(p) || ts.isTypeOperatorNode(p)) return 'nested';
  if (ts.isIndexSignatureDeclaration(p) || ts.isTupleTypeNode(p)) return 'nested';
  return 'nested';
}

function enclosingStatement(ts, node) {
  let cur = node;
  while (cur) {
    if (ts.isStatement(cur) || ts.isVariableDeclaration(cur) || ts.isParameter(cur)
      || ts.isPropertyDeclaration(cur) || ts.isMethodDeclaration(cur)
      || ts.isFunctionDeclaration(cur)) return cur;
    cur = cur.parent;
  }
  return node;
}

function printType(ts, checker, type, node) {
  if (!type) return null;
  try {
    return checker.typeToString(
      type, node,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    );
  } catch {
    return null;
  }
}

function isUnusableType(ts, type, text) {
  if (!type) return true;
  const flags = type.flags || 0;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Undefined
    | ts.TypeFlags.Null | ts.TypeFlags.Void)) return true;
  if (type.intrinsicName === 'error') return true;
  return isDiscardedTypeText(text);
}

function pushUnique(list, item) {
  if (!item || !item.text) return;
  if (list.some((x) => x.text === item.text && x.source === item.source)) return;
  list.push(item);
}

function relFromRoot(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

function absFromRoot(root, rel) {
  return resolve(root, rel);
}

function readProjectFile(root, rel) {
  return readFileSync(resolve(root, rel), 'utf8');
}

function writeProjectFile(root, rel, text) {
  writeFileAtomicSafeSync(resolve(root, rel), text, { repositoryRoot: root });
}

function applyTextEdits(original, edits) {
  const ordered = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let text = original;
  for (const e of ordered) {
    if (e.start < 0 || e.end > text.length || e.start > e.end) continue;
    text = text.slice(0, e.start) + e.text + text.slice(e.end);
  }
  return text;
}

function flattenMessage(ts, messageText) {
  if (typeof messageText === 'string') return messageText;
  try { return ts.flattenDiagnosticMessageText(messageText, '\n'); } catch { return String(messageText || ''); }
}

function diagKey(d) {
  return `${d.file}|${d.start}|${d.code}|${d.message}`;
}

function widenLiteralType(ts, checker, type) {
  if (!type) return type;
  try {
    if (typeof checker.getBaseTypeOfLiteralType === 'function') {
      const base = checker.getBaseTypeOfLiteralType(type);
      if (base) return base;
    }
  } catch { /* keep original */ }
  return type;
}

function unionTypeText(ts, checker, types, node) {
  const texts = [];
  for (const raw of types) {
    const t = widenLiteralType(ts, checker, raw);
    const text = printType(ts, checker, t, node);
    if (isUnusableType(ts, t, text)) return null;
    if (!texts.includes(text)) texts.push(text);
  }
  if (!texts.length) return null;
  if (texts.length === 1) return texts[0];
  const joined = texts.sort().join(' | ');
  return isDiscardedTypeText(joined) ? null : joined;
}

function functionKey(fn) {
  if (!fn) return null;
  const sf = fn.getSourceFile?.();
  if (!sf) return null;
  return `${sf.fileName}:${fn.pos}:${fn.end}`;
}

// Collect every call of `fn` across all programs. Matching is by source
// file + span so app functions called from tests still contribute.
function collectCallSiteArgTypesAt(ts, _checker, fn, paramIndex, sourceFiles) {
  const types = [];
  let complete = true;
  let calls = 0;
  if (!fn || !Array.isArray(fn.parameters) || paramIndex < 0) {
    return { types, complete: false, calls: 0 };
  }
  const want = functionKey(fn);
  const name = fn.name?.text || null;
  for (const item of sourceFiles) {
    const chk = item.checker;
    const visit = (n) => {
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        let match = false;
        try {
          const sig = chk.getResolvedSignature(n);
          const decl = sig?.declaration;
          if (decl && functionKey(decl) === want) match = true;
          if (!match && decl && name && decl.name && decl.name.text === name
            && decl.getSourceFile?.()?.fileName === fn.getSourceFile?.()?.fileName
            && decl.pos === fn.pos) match = true;
        } catch { /* ignore */ }
        if (match) {
          calls += 1;
          const arg = n.arguments && n.arguments[paramIndex];
          if (arg) {
            try { types.push(chk.getTypeAtLocation(arg)); } catch { complete = false; }
          } else if (!fn.parameters[paramIndex]?.questionToken && !fn.parameters[paramIndex]?.initializer) {
            complete = false;
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(item.sf);
  }
  if (!calls) complete = false;
  return { types, complete, calls };
}

function returnExpressionTypes(ts, checker, fn) {
  const types = [];
  if (!fn) return types;
  if (ts.isArrowFunction(fn) && fn.body && !ts.isBlock(fn.body)) {
    try { types.push(checker.getTypeAtLocation(fn.body)); } catch { /* skip */ }
    return types;
  }
  const body = fn.body;
  if (!body) return types;
  const visit = (n) => {
    if (n !== fn && ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) {
      try { types.push(checker.getTypeAtLocation(n.expression)); } catch { /* skip */ }
    }
    ts.forEachChild(n, visit);
  };
  visit(body);
  return types;
}

function identName(ts, node) {
  if (!node) return null;
  if (ts.isIdentifier(node)) return node.text;
  return null;
}

// Property reads/writes on a value: synthesize a structural helper.
function structuralTypeFromUsage(ts, checker, rootNode, valueName) {
  if (!rootNode || !valueName) return null;
  const props = new Map();
  let indexed = false;
  let indexValueTypes = [];
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && identName(ts, n.expression) === valueName) {
      const name = n.name?.text;
      if (name) {
        let t = null;
        try { t = checker.getTypeAtLocation(n); } catch { t = null; }
        const text = printType(ts, checker, t, n);
        const usable = !isUnusableType(ts, t, text);
        const prev = props.get(name);
        if (!prev) props.set(name, usable ? text : 'unknown');
        else if (usable && prev !== text && prev !== 'unknown') props.set(name, `${prev} | ${text}`);
        else if (usable && prev === 'unknown') props.set(name, text);
      }
    }
    if (ts.isElementAccessExpression(n) && identName(ts, n.expression) === valueName) {
      indexed = true;
      try {
        const t = checker.getTypeAtLocation(n);
        const text = printType(ts, checker, t, n);
        if (!isUnusableType(ts, t, text)) indexValueTypes.push(text);
      } catch { /* skip */ }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken?.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(n.left) && identName(ts, n.left.expression) === valueName) {
      const name = n.left.name?.text;
      if (name) {
        try {
          const t = checker.getTypeAtLocation(n.right);
          const text = printType(ts, checker, t, n.right);
          if (!isUnusableType(ts, t, text)) props.set(name, text);
          else if (!props.has(name)) props.set(name, 'unknown');
        } catch {
          if (!props.has(name)) props.set(name, 'unknown');
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(rootNode);
  if (!props.size && !indexed) return null;
  if (indexed && !props.size) {
    const uniq = [...new Set(indexValueTypes)];
    const vt = uniq.length === 1 ? uniq[0] : (uniq.length ? uniq.sort().join(' | ') : 'unknown');
    return `Record<string, ${vt}>`;
  }
  const fields = [...props.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}: ${v}`);
  if (indexed) {
    const uniq = [...new Set(indexValueTypes)];
    const vt = uniq.length === 1 ? uniq[0] : 'unknown';
    fields.push(`[key: string]: ${vt}`);
  }
  const text = `{ ${fields.join('; ')} }`;
  return text.length > TYPE_PRINT_LIMIT ? null : text;
}

function isUnknownSafeUse(ts, ident) {
  let cur = ident;
  let p = ident.parent;
  while (p && ts.isParenthesizedExpression(p) && p.expression === cur) {
    cur = p;
    p = p.parent;
  }
  if (!p) return false;
  if (ts.isTypeOfExpression(p) && p.expression === cur) return true;
  if (ts.isPrefixUnaryExpression(p) && p.operand === cur
    && p.operator === ts.SyntaxKind.ExclamationToken) return true;
  if (ts.isBinaryExpression(p)) {
    const op = p.operatorToken?.kind;
    const eq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
      || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
    if (eq) {
      const other = p.left === cur ? p.right : p.left;
      if (other && (other.kind === ts.SyntaxKind.NullKeyword
        || (ts.isIdentifier(other) && other.text === 'undefined'))) return true;
    }
  }
  if (ts.isCallExpression(p) && p.arguments && p.arguments.includes(cur)) {
    const callee = p.expression;
    const name = ts.isIdentifier(callee) ? callee.text
      : (ts.isPropertyAccessExpression(callee) ? callee.name?.text : null);
    if (name === 'stringify' || name === 'String' || name === 'Boolean' || name === 'Number') return true;
  }
  if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isConditionalExpression(p)) return true;
  if (ts.isTemplateSpan(p) || ts.isTemplateExpression(p)) return true;
  // Propriedade/índice: unknown só vale se o checker estreitou; o isolamento reverte se não.
  if (ts.isPropertyAccessExpression(p) && p.expression === cur) return true;
  if (ts.isElementAccessExpression(p) && p.expression === cur) return true;
  if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) return true;
  return false;
}

export function usageAcceptsUnknown(ts, root, name) {
  if (!ts || !root || typeof name !== 'string' || !name) return false;
  let seen = 0;
  let unsafe = false;
  const visit = (n) => {
    if (unsafe) return;
    if (ts.isIdentifier(n) && n.text === name) {
      const p = n.parent;
      const decl = p && ((ts.isParameter(p) && p.name === n) || (ts.isVariableDeclaration(p) && p.name === n)
        || (ts.isFunctionDeclaration(p) && p.name === n));
      if (!decl) {
        seen += 1;
        if (!isUnknownSafeUse(ts, n)) unsafe = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return seen > 0 && !unsafe;
}

function usageRootForOcc(ts, occ) {
  const parent = occ.node.parent;
  if (!parent) return null;
  if (occ.kind === 'param' && ts.isParameter(parent)) {
    return { root: parent.parent, name: identName(ts, parent.name) };
  }
  if (occ.kind === 'var' && ts.isVariableDeclaration(parent)) {
    return { root: parent.parent?.parent || parent.parent, name: identName(ts, parent.name) };
  }
  if (occ.kind === 'cast') {
    const expr = parent.parent;
    if (expr && ts.isPropertyAccessExpression(expr) && expr.expression === parent) {
      return { root: enclosingStatement(ts, parent), name: null, cast: parent };
    }
  }
  return null;
}

function extraPropsOnCast(ts, checker, castNode) {
  const props = new Map();
  let writes = false;
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && n.expression === castNode) {
      const name = n.name?.text;
      if (name) {
        const assigned = n.parent && ts.isBinaryExpression(n.parent)
          && n.parent.left === n && n.parent.operatorToken?.kind === ts.SyntaxKind.EqualsToken;
        if (assigned) writes = true;
        try {
          const t = assigned
            ? checker.getTypeAtLocation(n.parent.right)
            : checker.getTypeAtLocation(n);
          const text = printType(ts, checker, t, n);
          if (!isUnusableType(ts, t, text)) props.set(name, text);
          else if (!props.has(name)) props.set(name, assigned ? 'unknown' : 'unknown');
        } catch {
          if (!props.has(name)) props.set(name, 'unknown');
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  const stmt = enclosingStatement(ts, castNode);
  visit(stmt);
  // Also scan the whole source file: the same extra property is often
  // read in one function and written in another.
  const sf = castNode.getSourceFile?.();
  if (sf) visit(sf);
  if (!props.size) return null;
  const fields = [...props.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}${writes ? '' : '?'}: ${v}`);
  return { text: `{ ${fields.join('; ')} }`, writes };
}

function mutableHelper(baseText) {
  if (!baseText || isDiscardedTypeText(baseText)) return null;
  if (baseText.startsWith('readonly ') && baseText.endsWith('[]')) return baseText.slice('readonly '.length);
  if (baseText.endsWith('[]') || baseText.startsWith('Record<')) return null;
  return `{ -readonly [K in keyof ${baseText}]: ${baseText}[K] }`;
}

export function inferFromCallSitesAndUsage(ts, checker, occ, sourceFile, sourceFiles) {
  const inferred = [];
  const parent = occ.node.parent;
  const files = Array.isArray(sourceFiles) && sourceFiles.length
    ? sourceFiles
    : [{ sf: sourceFile, checker }];

  if (occ.kind === 'param' && parent && ts.isParameter(parent)) {
    const fn = parent.parent;
    const index = fn?.parameters ? fn.parameters.indexOf(parent) : -1;
    if (index >= 0) {
      const sites = collectCallSiteArgTypesAt(ts, checker, fn, index, files);
      // União mesmo com call site incompleto: ignora argumento any/unknown e
      // junta o que os chamadores realmente passaram.
      const usable = [];
      for (const t of sites.types) {
        const text = printType(ts, checker, widenLiteralType(ts, checker, t), parent);
        if (!isUnusableType(ts, t, text)) usable.push(t);
      }
      const union = usable.length ? unionTypeText(ts, checker, usable, parent) : null;
      if (union) pushUnique(inferred, { text: union, source: sites.complete ? 'call-sites' : 'call-sites-partial' });
    }
    const usage = usageRootForOcc(ts, occ);
    if (usage?.name && usage.root) {
      const structural = structuralTypeFromUsage(ts, checker, usage.root, usage.name);
      if (structural) pushUnique(inferred, { text: structural, source: 'usage-props' });
    }
  }

  if (occ.kind === 'return' && parent) {
    const union = unionTypeText(ts, checker, returnExpressionTypes(ts, checker, parent), parent);
    if (union) pushUnique(inferred, { text: union, source: 'return-expr' });
  }

  if (occ.kind === 'var' && parent && ts.isVariableDeclaration(parent)) {
    if (parent.initializer) {
      try {
        const initType = checker.getTypeAtLocation(parent.initializer);
        const initText = printType(ts, checker, initType, parent);
        if (!isUnusableType(ts, initType, initText)) {
          pushUnique(inferred, { text: initText, source: 'initializer' });
        }
      } catch { /* skip */ }
    }
    const usage = usageRootForOcc(ts, occ);
    if (usage?.name && usage.root) {
      const structural = structuralTypeFromUsage(ts, checker, usage.root, usage.name);
      if (structural) pushUnique(inferred, { text: structural, source: 'usage-props' });
    }
    // Later assignment in the same file (common in tests: bind imported fns).
    const name = identName(ts, parent.name);
    if (name && sourceFile) {
      const visit = (n) => {
        if (ts.isBinaryExpression(n) && n.operatorToken?.kind === ts.SyntaxKind.EqualsToken
          && identName(ts, n.left) === name) {
          try {
            const t = checker.getTypeAtLocation(n.right);
            const text = printType(ts, checker, t, n.right);
            if (!isUnusableType(ts, t, text)) pushUnique(inferred, { text, source: 'assignment' });
          } catch { /* skip */ }
        }
        ts.forEachChild(n, visit);
      };
      visit(sourceFile);
    }
  }

  if (occ.kind === 'cast' && parent && (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent))) {
    try {
      const apparent = checker.getTypeAtLocation(parent.expression);
      const appText = printType(ts, checker, apparent, parent);
      if (!isUnusableType(ts, apparent, appText)) {
        pushUnique(inferred, { text: appText, source: 'apparent' });
        const mut = mutableHelper(appText);
        if (mut) pushUnique(inferred, { text: mut, source: 'mutable-view' });
      }
    } catch { /* skip */ }
    const extra = extraPropsOnCast(ts, checker, parent);
    if (extra?.text) {
      try {
        const apparent = checker.getTypeAtLocation(parent.expression);
        const appText = printType(ts, checker, apparent, parent);
        if (!isUnusableType(ts, apparent, appText)) {
          pushUnique(inferred, { text: `${appText} & ${extra.text}`, source: 'usage-extra-props' });
        } else {
          pushUnique(inferred, { text: extra.text, source: 'usage-extra-props' });
        }
      } catch {
        pushUnique(inferred, { text: extra.text, source: 'usage-extra-props' });
      }
    }
    // Call-site of the callee when the cast is an argument.
    let cur = parent.parent;
    while (cur && !ts.isCallExpression(cur) && !ts.isNewExpression(cur) && !ts.isStatement(cur)) cur = cur.parent;
    if (cur && (ts.isCallExpression(cur) || ts.isNewExpression(cur))) {
      const args = cur.arguments || [];
      let index = -1;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === parent || (parent.pos >= args[i].pos && parent.end <= args[i].end)) { index = i; break; }
      }
      if (index >= 0) {
        try {
          const sig = checker.getResolvedSignature(cur);
          const params = sig?.parameters || [];
          const sym = params[index] || params[params.length - 1];
          if (sym) {
            const pType = checker.getTypeOfSymbolAtLocation(sym, cur);
            const pText = printType(ts, checker, pType, parent);
            if (!isUnusableType(ts, pType, pText)) pushUnique(inferred, { text: pText, source: 'callee-param' });
          }
        } catch { /* skip */ }
      }
    }
  }

  if ((occ.kind === 'nested' || occ.kind === 'array' || occ.kind === 'alias' || occ.kind === 'prop') && parent) {
    const usage = occ.node.parent;
    void usage;
    try {
      const ctx = checker.getContextualType(parent) || checker.getContextualType(occ.node);
      const ctxText = printType(ts, checker, ctx, parent);
      if (!isUnusableType(ts, ctx, ctxText)) pushUnique(inferred, { text: ctxText, source: 'contextual-usage' });
    } catch { /* skip */ }
  }

  return inferred.filter((item) => item.text && !isDiscardedTypeText(item.text) && item.text !== 'unknown');
}

function collectAnyOccurrences(ts, sf, relPath) {
  const out = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const start = node.getStart(sf);
      const stmt = enclosingStatement(ts, node);
      out.push({
        file: relPath, start, end: node.getEnd(), kind: classifyAny(ts, node), node,
        stmtStart: stmt.getStart(sf), stmtEnd: stmt.getEnd(),
        line: sf.getLineAndCharacterOfPosition(start).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function createCheckerSession(root) {
  const ts = loadTsForRoot(root);
  if (!ts || typeof root !== 'string' || !root) {
    return { ok: false, reason: 'typescript ou raiz ausente', builds: 0 };
  }
  const files = new Map();
  const services = [];
  const used = new Set();
  for (const configPath of orderedConfigs(root)) {
    const config = readJson(ts, configPath);
    if (!config) continue;
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath);
    if (!parsed.fileNames.length) continue;
    const key = parsed.fileNames.slice().sort().join('\0');
    if (used.has(key)) continue;
    used.add(key);
    for (const fileName of parsed.fileNames) {
      if (!files.has(fileName) && ts.sys.fileExists(fileName)) {
        files.set(fileName, { version: 0, text: ts.sys.readFile(fileName) ?? '' });
      }
    }
    const host = {
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: (f) => String(files.get(f)?.version ?? 0),
      getScriptSnapshot: (f) => {
        if (files.has(f)) return ts.ScriptSnapshot.fromString(files.get(f).text);
        if (!ts.sys.fileExists(f)) return undefined;
        const text = ts.sys.readFile(f);
        return text == null ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => root,
      getCompilationSettings: () => ({ ...parsed.options, noEmit: true }),
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath ? ts.sys.realpath.bind(ts.sys) : undefined,
    };
    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    services.push({ configPath, parsed, service, fileNames: parsed.fileNames });
  }
  if (!services.length) return { ok: false, reason: 'nenhum tsconfig com arquivos', builds: 0, ts };

  const session = { ok: true, root, ts, files, services, builds: 1, reason: null };
  session.snapshot = () => {
    const snap = new Map();
    for (const [k, v] of files) snap.set(k, { version: v.version, text: v.text });
    return snap;
  };
  session.restore = (snap) => {
    files.clear();
    for (const [k, v] of snap) files.set(k, { version: v.version + 1, text: v.text });
  };
  session.setText = (abs, text) => {
    const cur = files.get(abs);
    files.set(abs, { version: (cur?.version ?? 0) + 1, text });
  };
  session.reloadFromDisk = () => {
    for (const abs of [...files.keys()]) {
      if (!ts.sys.fileExists(abs)) continue;
      const text = ts.sys.readFile(abs) ?? '';
      if (files.get(abs)?.text !== text) session.setText(abs, text);
    }
  };
  session.sourceFiles = () => {
    const out = [];
    const seen = new Set();
    for (const s of services) {
      const program = s.service.getProgram();
      if (!program) continue;
      for (const sf of program.getSourceFiles()) {
        if (sf.isDeclarationFile || !isInsideRoot(root, sf.fileName) || !TS_EXT.has(extname(sf.fileName))) continue;
        if (seen.has(sf.fileName)) continue;
        seen.add(sf.fileName);
        out.push({ sf, service: s, program, checker: program.getTypeChecker() });
      }
    }
    return out;
  };
  session.allSourceFiles = () => {
    // Call sites of an app function live in tests: keep every program's files.
    const out = [];
    for (const s of services) {
      const program = s.service.getProgram();
      if (!program) continue;
      const checker = program.getTypeChecker();
      for (const sf of program.getSourceFiles()) {
        if (sf.isDeclarationFile || !isInsideRoot(root, sf.fileName) || !TS_EXT.has(extname(sf.fileName))) continue;
        out.push({ sf, service: s, program, checker });
      }
    }
    return out;
  };
  session.diagnosticsFor = (absFiles) => {
    const out = [];
    const want = new Set(absFiles);
    for (const s of services) {
      for (const fileName of s.fileNames) {
        if (want.size && !want.has(fileName)) continue;
        if (!isInsideRoot(root, fileName)) continue;
        const syntactic = s.service.getSyntacticDiagnostics(fileName);
        const semantic = s.service.getSemanticDiagnostics(fileName);
        for (const d of [...syntactic, ...semantic]) {
          if (d.category !== ts.DiagnosticCategory.Error) continue;
          out.push({
            file: relFromRoot(root, fileName),
            start: d.start ?? 0,
            end: (d.start ?? 0) + (d.length ?? 1),
            code: d.code,
            message: flattenMessage(ts, d.messageText),
            source: 'checker',
          });
        }
      }
    }
    return out;
  };
  session.baseline = session.diagnosticsFor([]);
  session.baselineKeys = new Set(session.baseline.map(diagKey));
  return session;
}

function newCheckerDiagnostics(session, absFiles) {
  return session.diagnosticsFor(absFiles).filter((d) => !session.baselineKeys.has(diagKey(d)));
}

function collectOccurrencesFromSession(session) {
  const { ts, root } = session;
  const seen = new Set();
  const out = [];
  const files = session.sourceFiles();
  const allFiles = session.allSourceFiles();
  for (const item of files) {
    const rel = relFromRoot(root, item.sf.fileName);
    for (const occ of collectAnyOccurrences(ts, item.sf, rel)) {
      const key = `${rel}:${occ.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      occ.program = item.program;
      occ.checker = item.checker;
      occ.sourceFile = item.sf;
      occ.sourceFiles = allFiles;
      occ.abs = item.sf.fileName;
      out.push(occ);
    }
  }
  out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.start - b.start));
  return out;
}

function applyEditsInMemory(session, edits) {
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  for (const [file, list] of byFile) {
    const abs = absFromRoot(session.root, file);
    const original = session.files.get(abs)?.text ?? readProjectFile(session.root, file);
    session.setText(abs, applyTextEdits(original, list));
  }
}

function writeMemoryToDisk(session, relFiles) {
  for (const file of relFiles) {
    const abs = absFromRoot(session.root, file);
    const text = session.files.get(abs)?.text;
    if (typeof text === 'string') writeProjectFile(session.root, file, text);
  }
}

function shiftedRanges(edits) {
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  const out = [];
  for (const list of byFile.values()) {
    const ordered = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
    let delta = 0;
    for (const e of ordered) {
      const start = e.start + delta;
      const end = start + String(e.text).length;
      const stmtStart = (e.occ?.stmtStart ?? e.start) + delta;
      const stmtEnd = (e.occ?.stmtEnd ?? e.end) + delta + (String(e.text).length - (e.end - e.start));
      out.push({ edit: e, start, end, stmtStart, stmtEnd });
      delta += String(e.text).length - (e.end - e.start);
    }
  }
  return out;
}

function binaryKeepMemory(session, edits, snap) {
  session.restore(snap);
  if (!edits.length) return [];
  applyEditsInMemory(session, edits);
  const touched = [...new Set(edits.map((e) => absFromRoot(session.root, e.file)))];
  if (!newCheckerDiagnostics(session, touched).length) return edits;
  if (edits.length === 1) {
    session.restore(snap);
    return [];
  }
  const mid = Math.ceil(edits.length / 2);
  const left = binaryKeepMemory(session, edits.slice(0, mid), snap);
  const leftSnap = session.snapshot();
  const right = binaryKeepMemory(session, edits.slice(mid), leftSnap);
  return [...left, ...right];
}

function isolateInMemory(session, edits, snap) {
  const touched = [...new Set(edits.map((e) => absFromRoot(session.root, e.file)))];
  applyEditsInMemory(session, edits);
  let fresh = newCheckerDiagnostics(session, touched);
  if (!fresh.length) return { kept: edits, reverted: [] };
  const shifted = shiftedRanges(edits);
  const reverted = [];
  let kept = [];
  for (const s of shifted) {
    const editRange = { start: s.start, end: s.end };
    const stmtRange = { start: s.stmtStart, end: Math.max(s.stmtEnd, s.end) };
    const hit = fresh.some((d) => d.file === s.edit.file && (rangesOverlap(editRange, d) || rangesOverlap(stmtRange, d)));
    if (hit) reverted.push(s.edit); else kept.push(s.edit);
  }
  session.restore(snap);
  if (kept.length) applyEditsInMemory(session, kept);
  fresh = newCheckerDiagnostics(session, touched);
  if (fresh.length) {
    const byFile = new Map();
    for (const e of kept) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    const bad = new Set(fresh.map((d) => d.file));
    const still = kept.filter((e) => !bad.has(e.file));
    session.restore(snap);
    if (still.length) applyEditsInMemory(session, still);
    for (const file of bad) {
      const group = byFile.get(file) || [];
      const keptGroup = binaryKeepMemory(session, group, session.snapshot());
      const keptSet = new Set(keptGroup);
      for (const e of group) if (!keptSet.has(e)) reverted.push(e);
      still.push(...keptGroup);
    }
    kept = still;
  }
  return { kept, reverted };
}

function mechanicalEditsFromMemory(session) {
  const edits = [];
  for (const [abs, rec] of session.files) {
    if (!isInsideRoot(session.root, abs) || !TS_EXT.has(extname(abs))) continue;
    const rel = relFromRoot(session.root, abs);
    const text = rec.text;
    const disableRe = /^[ \t]*\/\/[ \t]*eslint-disable-next-line[^\n]*\n/gm;
    let m;
    while ((m = disableRe.exec(text))) {
      edits.push({
        file: rel, start: m.index, end: m.index + m[0].length, text: '',
        occ: { file: rel, start: m.index, end: m.index + m[0].length, stmtStart: m.index, stmtEnd: m.index + m[0].length, kind: 'disable' },
        candidate: { rung: 'mechanical', typeText: '', asUnknownAs: false },
      });
    }
    const emptyInner = /(\b[\w$.]+)\.innerHTML\s*=\s*(['"])\2/g;
    while ((m = emptyInner.exec(text))) {
      edits.push({
        file: rel, start: m.index, end: m.index + m[0].length, text: `${m[1]}.replaceChildren()`,
        occ: { file: rel, start: m.index, end: m.index + m[0].length, stmtStart: m.index, stmtEnd: m.index + m[0].length, kind: 'innerHTML' },
        candidate: { rung: 'mechanical', typeText: '', asUnknownAs: false },
      });
    }
    const tplInner = /(\b[\w$]+)\.innerHTML\s*=\s*([^;]+);/g;
    while ((m = tplInner.exec(text))) {
      const rhs = m[2].trim();
      if (rhs === "''" || rhs === '""') continue;
      const target = m[1];
      const sink = target === 'template' ? `${target}.content` : target;
      const replacement = `{ const parsed = new DOMParser().parseFromString(${rhs}, 'text/html'); ${sink}.replaceChildren(...Array.from(parsed.body.childNodes, (node) => document.importNode(node, true))); }`;
      edits.push({
        file: rel, start: m.index, end: m.index + m[0].length, text: replacement,
        occ: { file: rel, start: m.index, end: m.index + m[0].length, stmtStart: m.index, stmtEnd: m.index + m[0].length, kind: 'innerHTML' },
        candidate: { rung: 'mechanical', typeText: '', asUnknownAs: false },
      });
    }
  }
  return edits;
}

function dropCastEdit(occ) {
  const parent = occ.node.parent;
  if (!parent || occ.kind !== 'cast') return null;
  const expr = parent.expression;
  if (!expr) return null;
  return {
    file: occ.file,
    start: expr.getEnd(),
    end: parent.getEnd(),
    text: '',
    occ,
    candidate: { rung: 'drop-cast', typeText: '', asUnknownAs: false },
  };
}

function replaceAnyEdit(occ, typeText, source) {
  return {
    file: occ.file, start: occ.start, end: occ.end, text: typeText, occ,
    candidate: { rung: source, typeText, asUnknownAs: false },
  };
}

function asUnknownAsEdit(occ, typeText, source) {
  const parent = occ.node.parent;
  if (!parent || occ.kind !== 'cast' || !parent.expression) return replaceAnyEdit(occ, typeText, source);
  return {
    file: occ.file, start: parent.expression.getEnd(), end: occ.end,
    text: ` as unknown as ${typeText}`, occ,
    candidate: { rung: 'as-unknown-as', typeText, asUnknownAs: true, source },
  };
}

function defaultProve(root, opts = {}) {
  const env = buildSanitizedEnv();
  const eslintBin = resolve(root, 'node_modules/.bin/eslint');
  const tscBin = resolve(root, 'node_modules/.bin/tsc');
  const diagnostics = [];
  let warnings = 0;
  let errors = 0;
  const lintOnly = !!opts.lintOnly;
  if (existsSync(eslintBin)) {
    const r = spawnSync(eslintBin, ['.', '--format', 'json'], {
      cwd: root, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, env, maxBuffer: 20 * 1024 * 1024,
    });
    try {
      const report = JSON.parse(r.stdout || '[]');
      for (const file of report) {
        const rel = relFromRoot(root, file.filePath);
        for (const msg of file.messages || []) {
          if (msg.severity === 2) errors += 1; else warnings += 1;
          diagnostics.push({
            file: rel, line: msg.line || 1, column: msg.column || 1,
            endLine: msg.endLine || msg.line || 1, endColumn: msg.endColumn || (msg.column || 1) + 1,
            ruleId: msg.ruleId, message: msg.message, source: 'eslint',
          });
        }
      }
    } catch {
      errors += 1;
      diagnostics.push({ file: '', line: 1, column: 1, message: 'eslint json inválido', source: 'eslint' });
    }
  } else {
    errors += 1;
    diagnostics.push({ file: '', line: 1, column: 1, message: 'eslint ausente', source: 'eslint' });
  }
  const tsconfigs = ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json']
    .map((n) => resolve(root, n)).filter((p) => existsSync(p));
  const typecheckTargets = tsconfigs.filter((p) => !p.endsWith(`${sep}tsconfig.json`) || tsconfigs.length === 1);
  let typecheckOk = true;
  if (!lintOnly && existsSync(tscBin)) {
    for (const cfg of typecheckTargets) {
      const r = spawnSync(tscBin, ['-p', cfg, '--noEmit', '--pretty', 'false'], {
        cwd: root, encoding: 'utf8', timeout: STEP_TIMEOUT_MS, env, maxBuffer: 20 * 1024 * 1024,
      });
      if (r.status !== 0) typecheckOk = false;
      const out = `${r.stdout || ''}\n${r.stderr || ''}`;
      const re = /^(.+)\((\d+),(\d+)\): error TS\d+: (.*)$/gm;
      let m;
      while ((m = re.exec(out))) {
        const abs = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
        diagnostics.push({
          file: relFromRoot(root, abs), line: Number(m[2]), column: Number(m[3]),
          endLine: Number(m[2]), endColumn: Number(m[3]) + 1, message: m[4], source: 'tsc',
        });
      }
    }
  }
  return { warnings, errors, typecheckOk, diagnostics, lintTotal: warnings + errors };
}

export function runFullSuite(root) {
  const env = buildSanitizedEnv();
  const vitest = resolve(root, 'node_modules/.bin/vitest');
  if (!existsSync(vitest)) return { ok: false, reason: 'vitest ausente', passed: 0, failed: 0 };
  const r = spawnSync(vitest, ['run'], {
    cwd: root, encoding: 'utf8', timeout: SUITE_TIMEOUT_MS, env, maxBuffer: 20 * 1024 * 1024,
  });
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  const pass = out.match(/Tests\s+(\d+)\s+passed/);
  const fail = out.match(/(\d+)\s+failed/);
  return {
    ok: r.status === 0,
    passed: pass ? Number(pass[1]) : 0,
    failed: fail ? Number(fail[1]) : (r.status === 0 ? 0 : 1),
    status: r.status,
  };
}

function proveWith(prove, root, opts = {}) {
  return typeof prove === 'function' ? prove(root) : defaultProve(root, opts);
}

function proofBroken(before, after) {
  return !after.typecheckOk || (after.errors || 0) > (before.errors || 0);
}

function attachDiskBaseline(session) {
  session.diskBaseline = new Map();
  for (const abs of session.files.keys()) {
    if (!isInsideRoot(session.root, abs)) continue;
    const rel = relFromRoot(session.root, abs);
    try { session.diskBaseline.set(rel, readProjectFile(session.root, rel)); } catch { /* skip */ }
  }
}

function dirtyFiles(session) {
  const dirty = [];
  if (session.diskBaseline) {
    for (const [rel, original] of session.diskBaseline) {
      const abs = absFromRoot(session.root, rel);
      const mem = session.files.get(abs)?.text;
      let disk = '';
      try { disk = readProjectFile(session.root, rel); } catch { disk = ''; }
      const current = typeof mem === 'string' ? mem : disk;
      if (current !== original || disk !== original) dirty.push(rel);
    }
    return dirty;
  }
  for (const [abs, rec] of session.files) {
    if (!isInsideRoot(session.root, abs)) continue;
    const rel = relFromRoot(session.root, abs);
    let disk = '';
    try { disk = readProjectFile(session.root, rel); } catch { disk = ''; }
    if (disk !== rec.text) dirty.push(rel);
  }
  return dirty;
}

function flushSessionToDisk(session) {
  const dirty = dirtyFiles(session);
  if (dirty.length) writeMemoryToDisk(session, dirty);
  return dirty;
}

function importedDirtyFiles(root, errorFiles, dirty) {
  const dirtySet = new Set(dirty);
  const hit = new Set();
  for (const errFile of errorFiles) {
    if (dirtySet.has(errFile)) hit.add(errFile);
    let text = '';
    try { text = readProjectFile(root, errFile); } catch { continue; }
    const re = /from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text))) {
      const base = errFile.split('/').slice(0, -1).join('/');
      const raw = (base ? `${base}/` : '') + m[1].replace(/^\.\//, '');
      const candidates = [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}/index.ts`];
      for (const c of candidates) {
        const norm = c.replace(/\/\.\//g, '/');
        if (dirtySet.has(norm)) hit.add(norm);
      }
    }
  }
  return [...hit];
}

function commitSession(session, prove, beforeProof, { write = true, proveAfter = true } = {}) {
  const dirty = dirtyFiles(session);
  if (write && dirty.length) writeMemoryToDisk(session, dirty);
  if (!proveAfter) return { proof: null, dirty };
  let proof = proveWith(prove, session.root);
  if (beforeProof && proofBroken(beforeProof, proof)) {
    const bad = new Set((proof.diagnostics || []).filter((d) => d.source === 'tsc').map((d) => d.file));
    const revert = importedDirtyFiles(session.root, [...bad], dirty);
    for (const rel of revert) {
      const original = session.diskBaseline.get(rel);
      if (typeof original === 'string') {
        writeProjectFile(session.root, rel, original);
        session.setText(absFromRoot(session.root, rel), original);
      }
    }
    proof = proveWith(prove, session.root);
    if (proofBroken(beforeProof, proof)) {
      for (const rel of dirty) {
        const original = session.diskBaseline.get(rel);
        if (typeof original !== 'string') continue;
        writeProjectFile(session.root, rel, original);
        session.setText(absFromRoot(session.root, rel), original);
      }
      proof = proveWith(prove, session.root);
    }
  }
  return { proof, dirty };
}

function runEdits(session, edits, deadline) {
  if (Date.now() > deadline) return { kept: [], reverted: [], timeboxed: true };
  if (!edits.length) return { kept: [], reverted: [], timeboxed: false };
  const snap = session.snapshot();
  const isolated = isolateInMemory(session, edits, snap);
  session.baseline = session.diagnosticsFor([]);
  session.baselineKeys = new Set(session.baseline.map(diagKey));
  return { kept: isolated.kept, reverted: isolated.reverted, timeboxed: false };
}

function dropCastEdits(session) {
  const occs = collectOccurrencesFromSession(session);
  const edits = [];
  for (const occ of occs) {
    if (occ.kind !== 'cast') continue;
    const drop = dropCastEdit(occ);
    if (drop) edits.push(drop);
  }
  return { occs, edits };
}

function candidatesForOcc(session, occ) {
  const inferred = inferFromCallSitesAndUsage(session.ts, occ.checker, occ, occ.sourceFile, occ.sourceFiles);
  const out = [];
  for (const inf of inferred) {
    if (!inf?.text || inf.text === 'unknown' || isDiscardedTypeText(inf.text)) continue;
    out.push(replaceAnyEdit(occ, inf.text, inf.source));
  }
  if (occ.kind === 'cast') {
    for (const inf of inferred) {
      if (!inf?.text || inf.text === 'unknown' || isDiscardedTypeText(inf.text)) continue;
      const e = asUnknownAsEdit(occ, inf.text, inf.source);
      if (e) out.push(e);
    }
  }
  // unknown só entra se o uso não revelou tipo: parâmetro/variável cujo
  // corpo só faz typeof / == null / JSON.stringify ainda precisa de anotação.
  if (occ.kind !== 'cast') out.push(replaceAnyEdit(occ, 'unknown', 'unknown'));
  return out;
}

function unknownAndCallerEdits(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (occ.kind !== 'param' && occ.kind !== 'var') continue;
    const parent = occ.node.parent;
    const inferred = inferFromCallSitesAndUsage(session.ts, occ.checker, occ, occ.sourceFile, occ.sourceFiles);
    const caller = inferred.find((x) => x.source === 'call-sites' || x.source === 'call-sites-partial');
    if (caller?.text) {
      const edit = replaceAnyEdit(occ, caller.text, caller.source);
      edit.occ = { ...occ, stmtStart: occ.start, stmtEnd: occ.end };
      edits.push(edit);
      continue;
    }
    const name = identName(session.ts, parent?.name);
    const root = occ.kind === 'param' ? (parent?.parent || occ.sourceFile) : occ.sourceFile;
    // Sem união de chamador: tenta unknown; o checker aceita se o uso estreita.
    if (!name || usageAcceptsUnknown(session.ts, root, name) || occ.kind === 'param' || occ.kind === 'var') {
      const edit = replaceAnyEdit(occ, 'unknown', 'unknown-narrow');
      edit.occ = { ...occ, stmtStart: occ.start, stmtEnd: occ.end };
      edits.push(edit);
    }
  }
  return edits;
}

function runCandidateRounds(session, deadline, maxRounds = 4) {
  const stats = { kept: 0, reverted: 0, asUnknownAs: 0, rounds: 0 };
  const keptAll = [];
  for (let round = 0; round < maxRounds; round++) {
    if (Date.now() > deadline) {
      stats.timeboxed = true;
      break;
    }
    const occs = collectOccurrencesFromSession(session);
    if (!occs.length) break;
    const edits = [];
    for (const occ of occs) {
      const cands = candidatesForOcc(session, occ);
      if (cands[round]) edits.push(cands[round]);
    }
    if (!edits.length) break;
    stats.rounds += 1;
    const result = runEdits(session, edits, deadline);
    stats.reverted += result.reverted.length;
    for (const e of result.kept) {
      keptAll.push(e);
      stats.kept += 1;
      if (e.candidate?.asUnknownAs) stats.asUnknownAs += 1;
    }
    if (!result.kept.length) continue;
  }
  return { stats, kept: keptAll };
}

export function remainingFocalList(root, session = null) {
  const own = session || createCheckerSession(root);
  if (!own.ok) return [];
  return collectOccurrencesFromSession(own).map((o) => ({
    file: o.file, line: o.line, kind: o.kind, start: o.start, end: o.end,
  }));
}

export function runDeterministicLintPasses({ root, prove, suite = false } = {}) {
  if (typeof root !== 'string' || !root) {
    return { ok: false, reason: 'raiz inválida', elapsedMs: 0 };
  }
  const t0 = Date.now();
  const stages = {};
  const mark = (name, started, extra = {}) => {
    stages[name] = { elapsedMs: Date.now() - started, ...extra };
  };

  let t = Date.now();
  const before = proveWith(prove, root);
  mark('baselineProof', t, { warnings: before.warnings, errors: before.errors });

  t = Date.now();
  const session = createCheckerSession(root);
  mark('program', t, { builds: session.builds, ok: session.ok });
  if (!session.ok) {
    return { ok: false, reason: session.reason, before, stages, elapsedMs: Date.now() - t0 };
  }
  attachDiskBaseline(session);

  t = Date.now();
  const mech = runEdits(session, mechanicalEditsFromMemory(session), Date.now() + CALLSITE_TIMEBOX_MS);
  mark('mechanical', t, { kept: mech.kept.length, reverted: mech.reverted.length });

  t = Date.now();
  const dropPlan = dropCastEdits(session);
  const batch = runEdits(session, dropPlan.edits, Date.now() + CALLSITE_TIMEBOX_MS);
  flushSessionToDisk(session);
  const afterBatchLint = proveWith(prove, root, { lintOnly: true });
  mark('batch', t, {
    attempted: dropPlan.edits.length, kept: batch.kept.length, reverted: batch.reverted.length,
    warnings: afterBatchLint.warnings, errors: afterBatchLint.errors,
  });

  t = Date.now();
  const usage = runCandidateRounds(session, Date.now() + CALLSITE_TIMEBOX_MS, 4);
  flushSessionToDisk(session);
  const afterUsageLint = proveWith(prove, root, { lintOnly: true });
  const asUnknownAs = usage.stats.asUnknownAs;
  mark('usage', t, {
    kept: usage.stats.kept, reverted: usage.stats.reverted, rounds: usage.stats.rounds,
    asUnknownAs, warnings: afterUsageLint.warnings, errors: afterUsageLint.errors,
  });

  t = Date.now();
  const narrowEdits = unknownAndCallerEdits(session);
  const narrow = runEdits(session, narrowEdits, Date.now() + CALLSITE_TIMEBOX_MS);
  flushSessionToDisk(session);
  const afterNarrowLint = proveWith(prove, root, { lintOnly: true });
  mark('unknownNarrow', t, {
    attempted: narrowEdits.length, kept: narrow.kept.length, reverted: narrow.reverted.length,
    warnings: afterNarrowLint.warnings, errors: afterNarrowLint.errors,
  });

  t = Date.now();
  const committed = commitSession(session, prove, before, { write: true, proveAfter: true });
  const after = committed.proof;
  mark('proof', t, {
    warnings: after.warnings, errors: after.errors, typecheckOk: after.typecheckOk, dirty: committed.dirty.length,
  });

  let suiteResult = null;
  if (suite) {
    t = Date.now();
    suiteResult = runFullSuite(root);
    mark('suite', t, suiteResult);
    if (!suiteResult.ok) {
      for (const [rel, text] of session.diskBaseline) writeProjectFile(root, rel, text);
      session.reloadFromDisk();
      t = Date.now();
      suiteResult = { ...runFullSuite(root), reverted: true };
      mark('suiteRevert', t, suiteResult);
    }
  }

  session.reloadFromDisk();
  const remaining = remainingFocalList(root, session);
  const anyLeft = (after.diagnostics || []).filter((d) => d.ruleId === '@typescript-eslint/no-explicit-any').length;
  const elapsedMs = Date.now() - t0;
  const remainingWarnings = after.warnings || 0;
  const projectedMs = projectEndToEndMs(elapsedMs, remainingWarnings);
  return {
    ok: true, before, after, suite: suiteResult,
    afterBatch: afterBatchLint, afterUsage: afterUsageLint, afterNarrow: afterNarrowLint,
    remaining, anyLeft, stages, builds: session.builds, elapsedMs,
    asUnknownAs,
    resolvedAny: Math.max(0, ((before.diagnostics || []).filter((d) => d.ruleId === '@typescript-eslint/no-explicit-any').length) - anyLeft),
    reverts: (mech.reverted.length + batch.reverted.length + usage.stats.reverted + narrow.reverted.length),
    projectedEndToEndMs: projectedMs,
    overBudget: projectedMs > END_TO_END_BUDGET_MS,
  };
}

function isMain() {
  const entry = process.argv[1] ? resolve(process.argv[1]) : '';
  return entry.endsWith(`${sep}callsite_pass.mjs`) || entry.endsWith('/callsite_pass.mjs');
}

if (isMain()) {
  const rootFlag = process.argv.indexOf('--root');
  const root = rootFlag >= 0 ? process.argv[rootFlag + 1] : '';
  const suite = process.argv.includes('--suite');
  if (!root) {
    process.stderr.write('uso: node lib/lib/callsite_pass.mjs --root <alvo> [--suite]\n');
    process.exit(1);
  }
  const result = runDeterministicLintPasses({ root, suite });
  const slim = {
    ...result,
    before: result.before ? { warnings: result.before.warnings, errors: result.before.errors, typecheckOk: result.before.typecheckOk } : null,
    after: result.after ? { warnings: result.after.warnings, errors: result.after.errors, typecheckOk: result.after.typecheckOk } : null,
    afterBatch: result.afterBatch ? { warnings: result.afterBatch.warnings, errors: result.afterBatch.errors } : null,
    afterUsage: result.afterUsage ? { warnings: result.afterUsage.warnings, errors: result.afterUsage.errors } : null,
    afterNarrow: result.afterNarrow ? { warnings: result.afterNarrow.warnings, errors: result.afterNarrow.errors } : null,
  };
  process.stdout.write(`${JSON.stringify(slim, null, 2)}\n`);
  process.exit(result.ok && result.after?.typecheckOk && (result.after?.errors || 0) === 0 ? 0 : 1);
}
