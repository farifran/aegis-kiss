// Deterministic lint pipeline for a TypeScript project (2027-01-01).
// Origin: cursor/ciclo-tipos-projeto @ ea831c2f (PR #398, faixa C).
// Default batch: mechanical disable/innerHTML, then checker-inferred types
// (apparent / contextual / callee) with in-memory isolation. Lane pass:
// reuse declared project, DOM and library types — index them once, match
// remaining `any` by alias, identifier name and accessed properties, and
// import the real name instead of synthesizing a new type.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { writeFileAtomicSafeSync } from './safe_fs.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { loadTypeScript } from './typescript_loader.mjs';
import { runCombinedPipeline } from './lint_batch.mjs';
import { runContextualTestRewritePass } from './checker_pass.mjs';

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const TYPE_PRINT_LIMIT = 180;
const STEP_TIMEOUT_MS = 120_000;
const SUITE_TIMEOUT_MS = 180_000;
export const PIPELINE_BUDGET_MS = 840_000;

const BUILTIN_TYPE_NAMES = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'unknown', 'never',
  'void', 'undefined', 'null', 'Record', 'Partial', 'Readonly', 'Required', 'Pick',
  'Omit', 'Exclude', 'Extract', 'NonNullable', 'Parameters', 'ReturnType', 'Array',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error',
  'ReadonlyArray', 'Awaited', 'InstanceType', 'ConstructorParameters',
]);

function loadTsForRoot(root) {
  if (typeof root === 'string' && root) {
    try {
      return createRequire(resolve(root, 'package.json'))('typescript');
    } catch { /* target has no local typescript */ }
  }
  return loadTypeScript();
}

function isInsideRoot(root, absPath) {
  const rel = relative(root, absPath);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isProjectSource(root, absPath) {
  if (!isInsideRoot(root, absPath)) return false;
  const rel = relFromRoot(root, absPath);
  return !rel.startsWith('node_modules/') && !rel.startsWith('dist/') && !rel.startsWith('coverage/');
}

function relFromRoot(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

function absFromRoot(root, rel) {
  return resolve(root, rel);
}

function readJson(ts, absPath) {
  const raw = ts.readConfigFile(absPath, ts.sys.readFile);
  if (raw.error) return null;
  return raw.config ?? null;
}

function listTsconfigPaths(root) {
  const names = [];
  let entries = [];
  try { entries = readdirSync(root); } catch { return names; }
  for (const name of entries.sort()) {
    if (!/^tsconfig.*\.json$/i.test(name)) continue;
    const abs = resolve(root, name);
    try { if (statSync(abs).isFile()) names.push(abs); } catch { /* skip */ }
  }
  return names;
}

function orderedConfigs(root) {
  const configs = listTsconfigPaths(root);
  const preferred = ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json'];
  return [
    ...preferred.map((n) => resolve(root, n)).filter((p) => configs.includes(p)),
    ...configs.filter((p) => !preferred.includes(p.slice(root.length + 1))),
  ];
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

function classifyAny(ts, node) {
  const p = node.parent;
  if (!p) return 'other';
  if ((ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)) && p.type === node) return 'cast';
  if (ts.isParameter(p) && p.type === node) return 'param';
  if (ts.isVariableDeclaration(p) && p.type === node) return 'var';
  if ((ts.isPropertyDeclaration(p) || ts.isPropertySignature(p)) && p.type === node) return 'prop';
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isArrowFunction(p)
    || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isFunctionTypeNode(p)
    || ts.isCallSignatureDeclaration(p)) && p.type === node) return 'return';
  if (ts.isTypeAliasDeclaration(p) && p.type === node) return 'alias';
  if (ts.isArrayTypeNode(p) && p.elementType === node) return 'array';
  if (ts.isTypeReferenceNode(p)) return 'generic';
  return 'nested';
}

function enclosingStatement(ts, node) {
  let cur = node;
  while (cur) {
    if (ts.isStatement(cur) || ts.isVariableDeclaration(cur) || ts.isParameter(cur)
      || ts.isPropertyDeclaration(cur) || ts.isMethodDeclaration(cur)) return cur;
    cur = cur.parent;
  }
  return node;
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

function contextualTypeOf(checker, node) {
  let cur = node;
  for (let i = 0; i < 6 && cur; i++) {
    try {
      const ctx = checker.getContextualType(cur);
      if (ctx) return ctx;
    } catch { /* incomplete nodes */ }
    cur = cur.parent;
  }
  return null;
}

function callArgumentInfo(ts, node) {
  let cur = node;
  while (cur && !ts.isCallExpression(cur) && !ts.isNewExpression(cur) && !ts.isStatement(cur)) {
    cur = cur.parent;
  }
  if (!cur || (!ts.isCallExpression(cur) && !ts.isNewExpression(cur))) return null;
  const args = cur.arguments || [];
  let index = -1;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === node || (node.pos >= args[i].pos && node.end <= args[i].end)) { index = i; break; }
  }
  if (index < 0) return null;
  return { call: cur, index };
}

function aliasNameOf(type) {
  const alias = type?.aliasSymbol?.name;
  if (alias && alias !== '__type' && alias !== 'default') return alias;
  const sym = type?.symbol?.name;
  if (sym && /^[A-Z][A-Za-z0-9_]*$/.test(sym) && sym !== '__type') return sym;
  return null;
}

function typeArgTexts(ts, checker, type, node) {
  const args = type?.aliasTypeArguments || type?.typeArguments;
  if (!args || !args.length) return '';
  const parts = [];
  for (const a of args) {
    const t = printType(ts, checker, a, node);
    if (isDiscardedTypeText(t) && t !== 'unknown') return null;
    parts.push(t);
  }
  return `<${parts.join(', ')}>`;
}

export function namedTypeText(ts, checker, type, node) {
  if (!type) return null;
  const alias = aliasNameOf(type);
  if (alias) {
    const args = typeArgTexts(ts, checker, type, node);
    if (args === null) return null;
    const text = `${alias}${args}`;
    return isDiscardedTypeText(text) ? printType(ts, checker, type, node) : text;
  }
  return printType(ts, checker, type, node);
}

function pushUnique(list, item) {
  if (!item || !item.text) return;
  if (list.some((x) => x.text === item.text)) return;
  list.push(item);
}

function inferDefaultCandidates(ts, checker, occ) {
  const node = occ.node;
  const parent = node.parent;
  const inferred = [];
  const ctx = contextualTypeOf(checker, parent || node);
  const ctxText = namedTypeText(ts, checker, ctx, parent || node);
  if (!isUnusableType(ts, ctx, ctxText)) pushUnique(inferred, { text: ctxText, source: 'contextual' });

  if (occ.kind === 'cast' && parent?.expression) {
    const info = callArgumentInfo(ts, parent);
    if (info) {
      try {
        const sig = checker.getResolvedSignature(info.call);
        const params = sig?.parameters || [];
        const sym = params[info.index] || params[params.length - 1];
        if (sym) {
          const pType = checker.getTypeOfSymbolAtLocation(sym, info.call);
          const pText = namedTypeText(ts, checker, pType, parent);
          if (!isUnusableType(ts, pType, pText)) pushUnique(inferred, { text: pText, source: 'parameter' });
        }
      } catch { /* missing signature */ }
    }
    try {
      const apparent = checker.getTypeAtLocation(parent.expression);
      const appText = namedTypeText(ts, checker, apparent, parent);
      if (!isUnusableType(ts, apparent, appText)) pushUnique(inferred, { text: appText, source: 'apparent' });
    } catch { /* skip */ }
  }

  if (occ.kind === 'var' && ts.isVariableDeclaration(parent) && parent.initializer) {
    try {
      const initType = checker.getTypeAtLocation(parent.initializer);
      const initText = namedTypeText(ts, checker, initType, parent);
      if (!isUnusableType(ts, initType, initText)) pushUnique(inferred, { text: initText, source: 'initializer' });
    } catch { /* skip */ }
  }
  return inferred;
}

function identifierOf(ts, occ) {
  const p = occ.node.parent;
  if (!p) return null;
  if ((ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isPropertySignature(p)) && p.name && ts.isIdentifier(p.name)) {
    return p.name.text;
  }
  return null;
}

function accessedProperties(ts, occ) {
  const props = new Set();
  const parent = occ.node.parent;
  let root = parent;
  if (ts.isVariableDeclaration(parent) && parent.name) root = parent;
  const scope = enclosingStatement(ts, occ.node) || parent;
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)
      && ((ts.isVariableDeclaration(parent) && parent.name && ts.isIdentifier(parent.name)
        && n.expression.text === parent.name.text)
        || (ts.isParameter(parent) && parent.name && ts.isIdentifier(parent.name)
          && n.expression.text === parent.name.text))) {
      props.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  if (scope) visit(scope);
  return [...props];
}

export function matchDeclaredTypeByName(ident, index) {
  if (typeof ident !== 'string' || !ident || !index) return null;
  const names = index.byName;
  if (!(names instanceof Map) || !names.size) return null;
  if (names.has(ident)) return ident;
  const pascal = ident.charAt(0).toUpperCase() + ident.slice(1);
  if (names.has(pascal)) return pascal;
  const lower = ident.toLowerCase();
  if (lower === 'state' || lower.endsWith('state')) {
    if (names.has('AppState')) return 'AppState';
  }
  let best = null;
  for (const name of names.keys()) {
    if (name.length < 3) continue;
    if (ident === name || ident.endsWith(name) || ident.toLowerCase().endsWith(name.toLowerCase())) {
      if (!best || name.length > best.length) best = name;
    }
  }
  return best;
}

export function matchDeclaredTypeByProperties(props, index) {
  if (!Array.isArray(props) || props.length < 2 || !index?.byName) return null;
  const wanted = new Set(props);
  let best = null;
  let bestScore = 0;
  let ties = 0;
  for (const [name, rec] of index.byName) {
    if (!rec?.properties?.length) continue;
    const have = new Set(rec.properties);
    let hit = 0;
    for (const p of wanted) if (have.has(p)) hit += 1;
    if (hit < 2 || hit < wanted.size) continue;
    const extra = rec.properties.length - hit;
    const score = hit * 10 - extra;
    if (score > bestScore) { best = name; bestScore = score; ties = 1; }
    else if (score === bestScore) ties += 1;
  }
  return ties === 1 ? best : null;
}

function relativeImport(fromFile, toFile) {
  let rel = relative(dirname(fromFile), toFile).split(sep).join('/');
  rel = rel.replace(/\.(tsx|ts|mts|cts)$/, '');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

export function ensureTypeImport(fileText, typeName, fromFile, declFile) {
  if (typeof fileText !== 'string' || typeof typeName !== 'string' || !typeName) {
    return { text: fileText, changed: false };
  }
  if (new RegExp(`\\b${typeName}\\b`).test(fileText)
    && (new RegExp(`import\\s+type\\s+\\{[^}]*\\b${typeName}\\b`).test(fileText)
      || new RegExp(`import\\s+\\{[^}]*\\b${typeName}\\b`).test(fileText)
      || new RegExp(`(?:interface|type|class|enum)\\s+${typeName}\\b`).test(fileText))) {
    return { text: fileText, changed: false };
  }
  if (!declFile || declFile === fromFile) return { text: fileText, changed: false };
  const spec = relativeImport(fromFile, declFile);
  const typeImport = new RegExp(`import\\s+type\\s+\\{([^}]*)\\}\\s+from\\s+['"]${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`);
  const m = fileText.match(typeImport);
  if (m) {
    const names = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (!names.includes(typeName)) names.push(typeName);
    names.sort();
    return { text: fileText.replace(typeImport, `import type { ${names.join(', ')} } from '${spec}'`), changed: true };
  }
  const valueImport = new RegExp(`import\\s+\\{([^}]*)\\}\\s+from\\s+['"]${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`);
  const vm = fileText.match(valueImport);
  if (vm) {
    const names = vm[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (!names.some((n) => n === typeName || n === `type ${typeName}`)) names.push(`type ${typeName}`);
    return { text: fileText.replace(valueImport, `import { ${names.join(', ')} } from '${spec}'`), changed: true };
  }
  const insert = `import type { ${typeName} } from '${spec}';\n`;
  const lines = fileText.split('\n');
  let idx = 0;
  if (lines[0]?.startsWith('#!')) idx = 1;
  while (idx < lines.length && (/^\s*$/.test(lines[idx]) || /^\s*\/[/*]/.test(lines[idx])
    || /^\s*\*/.test(lines[idx]) || /^\s*\/\//.test(lines[idx]) || lines[idx].includes('@license')
    || lines[idx].includes('@file') || lines[idx].includes('@description'))) idx += 1;
  lines.splice(idx, 0, insert.trimEnd());
  return { text: lines.join('\n'), changed: true };
}

function typeNamesNeeded(typeText) {
  const ids = String(typeText).match(/\b[A-Z][A-Za-z0-9_]*\b/g) || [];
  return [...new Set(ids.filter((id) => !BUILTIN_TYPE_NAMES.has(id)))];
}

export function indexDeclaredTypes(ts, programs, root) {
  const byName = new Map();
  const consider = (name, rec) => {
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
    const prev = byName.get(name);
    if (!prev || (rec.exported && !prev.exported) || ((rec.properties?.length || 0) > (prev.properties?.length || 0))) {
      byName.set(name, rec);
    }
  };
  for (const item of programs) {
    const checker = item.checker;
    for (const sf of item.program.getSourceFiles()) {
      if (!isProjectSource(root, sf.fileName)) continue;
      const rel = relFromRoot(root, sf.fileName);
      const visit = (node) => {
        if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)
          || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
          const name = node.name.text;
          const exported = !!(node.modifiers || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
            || sf.isDeclarationFile;
          const properties = [];
          if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
            for (const mem of node.members || []) {
              if (mem.name && ts.isIdentifier(mem.name)) properties.push(mem.name.text);
            }
          } else if (ts.isTypeAliasDeclaration(node) && node.type && ts.isTypeLiteralNode(node.type)) {
            for (const mem of node.type.members || []) {
              if (mem.name && ts.isIdentifier(mem.name)) properties.push(mem.name.text);
            }
          }
          consider(name, {
            name, file: rel, abs: sf.fileName, exported, properties,
            lib: !isInsideRoot(root, sf.fileName),
          });
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      try {
        const moduleSym = checker.getSymbolAtLocation(sf);
        if (moduleSym) {
          for (const exp of checker.getExportsOfModule(moduleSym)) {
            if (exp.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) {
              const decls = exp.getDeclarations() || [];
              const decl = decls[0];
              const file = decl?.getSourceFile()?.fileName;
              if (!file) continue;
              consider(exp.getName(), {
                name: exp.getName(),
                file: isInsideRoot(root, file) ? relFromRoot(root, file) : file,
                abs: file,
                exported: true,
                properties: byName.get(exp.getName())?.properties || [],
                lib: !isInsideRoot(root, file),
              });
            }
          }
        }
      } catch { /* unbound source file */ }
    }
  }
  return { byName };
}

function projectSymbolOfType(type, root) {
  const sym = type?.aliasSymbol || type?.symbol;
  if (!sym || typeof sym.getName !== 'function') return null;
  const name = sym.getName();
  if (!name || name === '__type' || name === 'default') return null;
  const decls = typeof sym.getDeclarations === 'function' ? (sym.getDeclarations() || []) : [];
  for (const decl of decls) {
    const file = decl?.getSourceFile?.()?.fileName;
    if (file && isProjectSource(root, file)) {
      return { name, file: relFromRoot(root, file), abs: file };
    }
  }
  return null;
}

function inferProjectTypeCandidates(ts, checker, occ, index, sourceFile, root) {
  const out = [];
  const parent = occ.node.parent;
  const considerType = (type, source) => {
    if (!type) return;
    const decl = projectSymbolOfType(type, root);
    const text = namedTypeText(ts, checker, type, parent || occ.node);
    if (decl && index.byName.has(decl.name)) {
      const printed = (!isDiscardedTypeText(text) && text.startsWith(decl.name)) ? text : decl.name;
      if (!isDiscardedTypeText(printed)) {
        pushUnique(out, { text: printed, source, typeName: decl.name, declFile: decl.file });
      }
      return;
    }
    if (!isUnusableType(ts, type, text) && !isDiscardedTypeText(text)) {
      pushUnique(out, { text, source, typeName: aliasNameOf(type) });
    }
  };

  const ctx = contextualTypeOf(checker, parent || occ.node);
  if (ctx) considerType(ctx, 'project-contextual');

  if (occ.kind === 'cast' && parent?.expression) {
    try { considerType(checker.getTypeAtLocation(parent.expression), 'project-apparent'); } catch { /* skip */ }
    const info = callArgumentInfo(ts, parent);
    if (info) {
      try {
        const sig = checker.getResolvedSignature(info.call);
        const params = sig?.parameters || [];
        const sym = params[info.index] || params[params.length - 1];
        if (sym) considerType(checker.getTypeOfSymbolAtLocation(sym, info.call), 'project-parameter');
      } catch { /* skip */ }
    }
  }
  if (occ.kind === 'var' && ts.isVariableDeclaration(parent) && parent.initializer) {
    try { considerType(checker.getTypeAtLocation(parent.initializer), 'project-initializer'); } catch { /* skip */ }
  }
  if ((occ.kind === 'param' || occ.kind === 'return' || occ.kind === 'var') && parent) {
    try {
      const annotated = checker.getTypeAtLocation(parent);
      considerType(annotated, 'project-annotated');
    } catch { /* skip */ }
  }
  return out.filter((c) => c.text && c.text !== 'any' && c.text !== 'unknown');
}

export function findAnyOnLine(ts, fileName, fileText, line, kind) {
  const sf = ts.createSourceFile(
    fileName, fileText, ts.ScriptTarget.Latest, true,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const ln = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (ln === line && (!kind || classifyAny(ts, node) === kind)) {
        hits.push({ start: node.getStart(sf), end: node.getEnd(), line: ln });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function spawnTool(root, bin, args, timeoutMs) {
  const exe = resolve(root, 'node_modules/.bin', bin);
  const cmd = existsSync(exe) ? exe : bin;
  const result = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: buildSanitizedEnv({ PATH: process.env.PATH, HOME: process.env.HOME }),
    maxBuffer: 16_777_216,
  });
  return result;
}

export function countLintJson(root) {
  const result = spawnTool(root, 'eslint', ['.', '-f', 'json'], STEP_TIMEOUT_MS);
  let data = [];
  try { data = JSON.parse(result.stdout || '[]'); } catch {
    return { ok: false, warnings: -1, errors: -1, files: 0, diagnostics: [], reason: 'eslint json inválido' };
  }
  let warnings = 0;
  let errors = 0;
  const files = new Set();
  const diagnostics = [];
  const rules = new Map();
  for (const f of data) {
    warnings += f.warningCount || 0;
    errors += f.errorCount || 0;
    if ((f.warningCount || 0) + (f.errorCount || 0) > 0) files.add(f.filePath);
    for (const m of f.messages || []) {
      diagnostics.push({
        file: relFromRoot(root, f.filePath),
        line: m.line, column: m.column, ruleId: m.ruleId, severity: m.severity, message: m.message,
      });
      const key = m.ruleId || 'none';
      rules.set(key, (rules.get(key) || 0) + 1);
    }
  }
  return {
    ok: errors === 0, warnings, errors, files: files.size, diagnostics,
    rules: Object.fromEntries(rules),
  };
}

export function runTypecheck(root) {
  const app = spawnTool(root, 'tsc', ['-p', 'tsconfig.app.json', '--noEmit'], STEP_TIMEOUT_MS);
  const test = spawnTool(root, 'tsc', ['-p', 'tsconfig.test.json', '--noEmit'], STEP_TIMEOUT_MS);
  return {
    ok: app.status === 0 && test.status === 0,
    appOk: app.status === 0,
    testOk: test.status === 0,
    appOut: (app.stdout || '') + (app.stderr || ''),
    testOut: (test.stdout || '') + (test.stderr || ''),
  };
}

export function runFullSuite(root) {
  const result = spawnTool(root, 'vitest', ['run'], SUITE_TIMEOUT_MS);
  const out = `${result.stdout || ''}\n${result.stderr || ''}`;
  const pass = out.match(/Tests\s+(\d+)\s+passed/);
  const fail = out.match(/(\d+)\s+failed/);
  const passed = pass ? Number(pass[1]) : 0;
  const failed = fail ? Number(fail[1]) : (result.status === 0 ? 0 : 1);
  return { ok: result.status === 0 && failed === 0, passed, failed, status: result.status, out: out.slice(-4000) };
}

export function proveProject(root, { lintOnly = false, suite = false } = {}) {
  const lint = countLintJson(root);
  if (lintOnly) return { ...lint, typecheckOk: null, suite: null };
  const tsc = runTypecheck(root);
  const suiteResult = suite ? runFullSuite(root) : null;
  return {
    ...lint,
    typecheckOk: tsc.ok,
    tsc,
    suite: suiteResult,
    ok: lint.errors === 0 && tsc.ok && (!suite || suiteResult.ok),
  };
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
  session.programs = () => services.map((s) => ({
    configPath: s.configPath, program: s.service.getProgram(), checker: s.service.getProgram()?.getTypeChecker(),
    fileNames: s.fileNames, service: s.service,
  })).filter((p) => p.program && p.checker);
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
  session.diagnosticsFor = (absFiles) => {
    const out = [];
    const want = absFiles && absFiles.length ? new Set(absFiles) : null;
    for (const s of services) {
      for (const fileName of s.fileNames) {
        if (want && !want.has(fileName)) continue;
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
          });
        }
      }
    }
    return out;
  };
  session.baseline = [];
  session.baselineKeys = new Set();
  session.diskBaseline = new Map();
  for (const abs of files.keys()) {
    if (!isInsideRoot(root, abs)) continue;
    session.diskBaseline.set(relFromRoot(root, abs), files.get(abs).text);
  }
  return session;
}

function dirtyAbsFiles(session) {
  const out = [];
  for (const [abs, rec] of session.files) {
    if (!isInsideRoot(session.root, abs) || !TS_EXT.has(extname(abs))) continue;
    const rel = relFromRoot(session.root, abs);
    const original = session.diskBaseline.get(rel);
    if (original !== rec.text) out.push(abs);
  }
  return out;
}

function newDiagnostics(session) {
  // Isolation stays on dirty files so the pass stays inside the wall-time
  // budget. Cross-file breakage is caught by the single final tsc proof.
  const dirty = dirtyAbsFiles(session);
  if (!dirty.length) return [];
  return session.diagnosticsFor(dirty).filter((d) => !session.baselineKeys.has(diagKey(d)));
}

function collectOccurrencesFromSession(session) {
  const seen = new Set();
  const out = [];
  for (const item of session.sourceFiles()) {
    const rel = relFromRoot(session.root, item.sf.fileName);
    for (const occ of collectAnyOccurrences(session.ts, item.sf, rel)) {
      const key = `${rel}:${occ.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      occ.checker = item.checker;
      occ.sourceFile = item.sf;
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
    const original = session.files.get(abs)?.text ?? readFileSync(abs, 'utf8');
    session.setText(abs, applyTextEdits(original, list));
  }
}

function writeMemoryToDisk(session) {
  const dirty = [];
  for (const [rel, original] of session.diskBaseline) {
    const abs = absFromRoot(session.root, rel);
    const mem = session.files.get(abs)?.text;
    if (typeof mem === 'string' && mem !== original) {
      writeFileAtomicSafeSync(abs, mem, { repositoryRoot: session.root });
      dirty.push(rel);
    }
  }
  return dirty;
}

function rangesOverlap(a, b) {
  if (!a || !b) return false;
  return a.start < b.end && b.start < a.end;
}

function isolateEdits(session, edits, snap) {
  session.restore(snap);
  if (!edits.length) return { kept: [], reverted: [] };
  applyEditsInMemory(session, edits);
  let fresh = newDiagnostics(session);
  if (!fresh.length) return { kept: edits, reverted: [] };

  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  const kept = [];
  const reverted = [];
  for (const [file, group] of byFile) {
    const ordered = [...group].sort((a, b) => a.start - b.start || a.end - b.end);
    let delta = 0;
    const diags = fresh.filter((d) => d.file === file);
    if (!diags.length) { kept.push(...group); continue; }
    for (const e of ordered) {
      const start = e.start + delta;
      const end = start + String(e.text).length;
      const stmtStart = (e.occ?.stmtStart ?? e.start) + delta;
      const stmtEnd = (e.occ?.stmtEnd ?? e.end) + delta + (String(e.text).length - (e.end - e.start));
      const hit = diags.some((d) => rangesOverlap({ start, end }, d) || rangesOverlap({ start: stmtStart, end: stmtEnd }, d));
      if (hit) reverted.push(e); else kept.push(e);
      delta += String(e.text).length - (e.end - e.start);
    }
  }
  session.restore(snap);
  if (kept.length) applyEditsInMemory(session, kept);
  fresh = newDiagnostics(session);
  if (fresh.length) {
    const stillBad = new Set(fresh.map((d) => d.file));
    const survive = kept.filter((e) => !stillBad.has(e.file));
    reverted.push(...kept.filter((e) => stillBad.has(e.file)));
    session.restore(snap);
    if (survive.length) applyEditsInMemory(session, survive);
    if (newDiagnostics(session).length) {
      session.restore(snap);
      return { kept: [], reverted: edits };
    }
    return { kept: survive, reverted };
  }
  return { kept, reverted };
}

function mechanicalEdits(session, lint) {
  const edits = [];
  const unused = (lint?.diagnostics || []).filter((d) => !d.ruleId && /unused/i.test(d.message || ''));
  for (const d of unused) {
    const abs = absFromRoot(session.root, d.file);
    const text = session.files.get(abs)?.text;
    if (typeof text !== 'string') continue;
    const lines = text.split('\n');
    const idx = (d.line || 1) - 1;
    if (idx < 0 || idx >= lines.length) continue;
    if (!/eslint-disable/.test(lines[idx])) continue;
    const start = lines.slice(0, idx).reduce((n, l) => n + l.length + 1, 0);
    const end = start + lines[idx].length + (idx < lines.length - 1 ? 1 : 0);
    edits.push({ file: d.file, start, end, text: '', candidate: { rung: 'mechanical', typeText: '' } });
  }
  for (const item of session.sourceFiles()) {
    const rel = relFromRoot(session.root, item.sf.fileName);
    const visit = (node) => {
      if (session.ts.isBinaryExpression(node)
        && node.operatorToken.kind === session.ts.SyntaxKind.EqualsToken
        && session.ts.isPropertyAccessExpression(node.left)
        && node.left.name.text === 'innerHTML'
        && session.ts.isStringLiteral(node.right)
        && node.right.text === '') {
        const stmt = node.parent;
        if (stmt && session.ts.isExpressionStatement(stmt)) {
          const start = node.getStart(item.sf);
          const end = node.getEnd();
          const left = node.left.getText(item.sf);
          edits.push({
            file: rel, start, end, text: `${left.replace(/\.innerHTML$/, '')}.replaceChildren()`,
            candidate: { rung: 'mechanical', typeText: '' },
          });
        }
      }
      session.ts.forEachChild(node, visit);
    };
    visit(item.sf);
  }
  return edits;
}

function editsForCandidates(occs, pick) {
  const edits = [];
  const used = [];
  const ordered = [...occs].sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
  for (const occ of ordered) {
    if (used.some((u) => u.file === occ.file && u.start < occ.end && occ.start < u.end)) continue;
    const cand = pick(occ);
    if (!cand) continue;
    edits.push({
      file: occ.file, start: occ.start, end: occ.end, text: cand.text, occ, candidate: cand,
    });
    used.push(occ);
  }
  return edits;
}

function refreshBaseline(session) {
  const dirty = dirtyAbsFiles(session);
  session.baseline = dirty.length ? session.diagnosticsFor(dirty) : [];
  session.baselineKeys = new Set(session.baseline.map(diagKey));
}

export function runDefaultBatch(session, lint) {
  const stats = { mechanical: 0, inferred: 0, unknown: 0, reverted: 0 };
  const snap0 = session.snapshot();
  const mech = mechanicalEdits(session, lint);
  if (mech.length) {
    applyEditsInMemory(session, mech);
    stats.mechanical = mech.length;
    refreshBaseline(session);
  }
  process.stderr.write(`[batch] mechanical ${stats.mechanical}\n`);

  for (let round = 0; round < 3; round++) {
    const occs = collectOccurrencesFromSession(session);
    process.stderr.write(`[batch] round ${round + 1} remaining ${occs.length}\n`);
    if (!occs.length) break;
    const snap = session.snapshot();
    const inferredEdits = editsForCandidates(occs, (occ) => {
      const inferred = inferDefaultCandidates(session.ts, occ.checker, occ);
      return inferred[0] ? { ...inferred[0], rung: 'inferred' } : null;
    });
    if (inferredEdits.length) {
      const isolated = isolateEdits(session, inferredEdits, snap);
      stats.inferred += isolated.kept.length;
      stats.reverted += isolated.reverted.length;
      refreshBaseline(session);
      process.stderr.write(`[batch] inferred kept ${isolated.kept.length} reverted ${isolated.reverted.length}\n`);
    }
    const left = collectOccurrencesFromSession(session);
    if (!left.length) break;
    const snapU = session.snapshot();
    const unknownEdits = editsForCandidates(left, (occ) => ({ text: 'unknown', source: 'ladder', rung: 'unknown' }));
    const isolatedU = isolateEdits(session, unknownEdits, snapU);
    stats.unknown += isolatedU.kept.length;
    stats.reverted += isolatedU.reverted.length;
    refreshBaseline(session);
    process.stderr.write(`[batch] unknown kept ${isolatedU.kept.length} reverted ${isolatedU.reverted.length}\n`);
    if (!isolatedU.kept.length && !inferredEdits.length) break;
  }
  return { stats, snap0 };
}

function applyProjectCandidate(session, occ, cand, index) {
  const abs = occ.abs;
  let text = session.files.get(abs)?.text ?? occ.sourceFile.text;
  const needed = typeNamesNeeded(cand.text);
  if (cand.typeName) needed.push(cand.typeName);
  for (const name of [...new Set(needed)]) {
    const rec = index.byName.get(name);
    if (!rec || rec.lib) continue;
    const ensured = ensureTypeImport(text, name, occ.file, rec.file);
    text = ensured.text;
  }
  session.setText(abs, text);
  // Recompute occurrence span after import insertion by searching the original any at the same line.
  const sfText = session.files.get(abs).text;
  return { text: sfText };
}

function importEditsForFile(session, file, typeNames, index) {
  const abs = absFromRoot(session.root, file);
  let text = session.files.get(abs)?.text ?? '';
  let changed = false;
  for (const name of typeNames) {
    const rec = index.byName.get(name);
    if (!rec || rec.lib) continue;
    const ensured = ensureTypeImport(text, name, file, rec.file);
    text = ensured.text;
    changed = changed || ensured.changed;
  }
  return changed ? { file, text } : null;
}

export function runProjectTypesPass(session) {
  const stats = { kept: 0, imported: 0, reverted: 0, bySource: {} };
  const programs = session.programs();
  const index = indexDeclaredTypes(session.ts, programs, session.root);
  process.stderr.write(`[project] indexed ${index.byName.size} project types\n`);

  const occs = collectOccurrencesFromSession(session).filter((o) => o.file !== 'services/cloud.ts');
  process.stderr.write(`[project] remaining ${occs.length} (cloud.ts fica com a faixa B)\n`);
  for (const occ of occs) {
    const liveList = collectOccurrencesFromSession(session).filter((o) => o.file === occ.file
      && o.line === occ.line && o.kind === occ.kind);
    const current = liveList.find((o) => o.start === occ.start) || liveList[0];
    if (!current) continue;
    if (current.sourceFile.text.slice(current.start, current.end) !== 'any') continue;
    const cands = inferProjectTypeCandidates(
      session.ts, current.checker, current, index, current.sourceFile, session.root,
    );
    let kept = false;
    for (const cand of cands) {
      const snap = session.snapshot();
      const abs = absFromRoot(session.root, current.file);
      const before = session.files.get(abs)?.text ?? '';
      const names = typeNamesNeeded(cand.text);
      if (cand.typeName) names.push(cand.typeName);
      const imported = importEditsForFile(session, current.file, names, index);
      if (imported) session.setText(abs, imported.text);
      const after = session.files.get(abs)?.text ?? '';
      const lineDelta = after.split('\n').length - before.split('\n').length;
      const hits = findAnyOnLine(session.ts, current.file, after, current.line + lineDelta, current.kind);
      const hit = hits.length === 1 ? hits[0] : hits.find((h) => after.slice(h.start, h.end) === 'any');
      if (!hit || after.slice(hit.start, hit.end) !== 'any') {
        session.restore(snap);
        stats.reverted += 1;
        continue;
      }
      applyEditsInMemory(session, [{ file: current.file, start: hit.start, end: hit.end, text: cand.text }]);
      const patched = session.files.get(abs)?.text ?? '';
      if (patched.includes('.AppState') || /\bas any\)\.[A-Z]/.test(patched)) {
        session.restore(snap);
        stats.reverted += 1;
        continue;
      }
      if (!newDiagnostics(session).length) {
        stats.kept += 1;
        if (imported) stats.imported += 1;
        stats.bySource[cand.source] = (stats.bySource[cand.source] || 0) + 1;
        refreshBaseline(session);
        kept = true;
        break;
      }
      session.restore(snap);
      stats.reverted += 1;
    }
    if (!kept) { /* occurrence stays any */ }
  }
  process.stderr.write(`[project] kept ${stats.kept} reverted ${stats.reverted} imported ${stats.imported}\n`);
  return { stats, indexSize: index.byName.size };
}

export function remainingAny(session) {
  return collectOccurrencesFromSession(session).map((o) => ({
    file: o.file, line: o.line, kind: o.kind,
  }));
}

export function estimateRobotMs(remainingWarnings, remainingFiles) {
  if (!Number.isFinite(remainingWarnings) || remainingWarnings <= 0) return 0;
  const files = Number.isFinite(remainingFiles) && remainingFiles > 0 ? remainingFiles : 1;
  // File-slice arm (2027-01-01): 385.5s wall / 43 files. Use that rate on leftover files,
  // plus a small per-warning cost, so leftover judgment is visible in the 840s budget.
  return Math.round(files * 9000 + remainingWarnings * 1500);
}

function pascalProp(name) {
  return String(name || '').replace(/(^|_)([a-zA-Z0-9])/g, (_, __, c) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '');
}

export function runExtendedDeclaredPass(session) {
  const stats = { kept: 0, reverted: 0 };
  const occs = collectOccurrencesFromSession(session);
  for (const occ of occs) {
    if (occ.kind !== 'cast') continue;
    const parent = occ.node.parent;
    if (!parent?.expression) continue;
    let cur = parent;
    while (cur.parent && session.ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
    const access = cur.parent;
    if (!access || !session.ts.isPropertyAccessExpression(access) || access.expression !== cur) continue;
    const prop = access.name?.text;
    if (!prop) continue;
    let exprType = null;
    try { exprType = occ.checker.getTypeAtLocation(parent.expression); } catch { continue; }
    const base = namedTypeText(session.ts, occ.checker, exprType, parent);
    if (!base || isDiscardedTypeText(base) || base.length > 60) continue;
    if (occ.checker.getPropertyOfType(exprType, prop)) continue;
    const iface = `${base.replace(/[^A-Za-z0-9]/g, '')}With${pascalProp(prop)}`;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(iface)) continue;
    const snap = session.snapshot();
    const abs = absFromRoot(session.root, occ.file);
    let text = session.files.get(abs)?.text ?? '';
    if (!new RegExp(`\\binterface\\s+${iface}\\b`).test(text)) {
      const decl = `interface ${iface} extends ${base} { ${prop}?: unknown }\n`;
      const lines = text.split('\n');
      let idx = 0;
      while (idx < lines.length && (/^\s*$/.test(lines[idx]) || /^\s*\/[/*]/.test(lines[idx])
        || /^\s*\*/.test(lines[idx]) || /^\s*\/\//.test(lines[idx]) || /^\s*import\b/.test(lines[idx])
        || lines[idx].includes('@license') || lines[idx].includes('@file'))) idx += 1;
      lines.splice(idx, 0, decl.trimEnd());
      text = lines.join('\n');
      session.setText(abs, text);
    }
    const lineDelta = (session.files.get(abs)?.text ?? '').split('\n').length
      - (snap.get(abs)?.text ?? '').split('\n').length;
    const hits = findAnyOnLine(session.ts, occ.file, session.files.get(abs).text, occ.line + lineDelta, 'cast');
    const hit = hits.length === 1 ? hits[0] : hits.find((h) => (session.files.get(abs).text.slice(h.start, h.end) === 'any'));
    if (!hit) { session.restore(snap); stats.reverted += 1; continue; }
    applyEditsInMemory(session, [{ file: occ.file, start: hit.start, end: hit.end, text: iface }]);
    if (!newDiagnostics(session).length) {
      stats.kept += 1;
      refreshBaseline(session);
    } else {
      session.restore(snap);
      stats.reverted += 1;
    }
  }
  process.stderr.write(`[extend] kept ${stats.kept} reverted ${stats.reverted}\n`);
  return { stats };
}

export function runLintPipeline({ root, suite = true } = {}) {
  const t0 = Date.now();
  const stages = {};
  const mark = (name, started, extra = {}) => { stages[name] = { elapsedMs: Date.now() - started, ...extra }; };

  let t = Date.now();
  const before = proveProject(root, { lintOnly: true });
  mark('baselineLint', t, { warnings: before.warnings, errors: before.errors, files: before.files });
  process.stderr.write(`[proof] baseline lint ${before.warnings}/${before.errors} files ${before.files}\n`);

  t = Date.now();
  const base = runCombinedPipeline({ root, suite: false });
  const afterBase = proveProject(root, { lintOnly: true });
  process.stderr.write(`[proof] after combined base lint ${afterBase.warnings}/${afterBase.errors}\n`);
  mark('combinedBase', t, {
    warnings: afterBase.warnings, errors: afterBase.errors, files: afterBase.files,
    elapsedBase: base.elapsedMs,
  });

  t = Date.now();
  // Combined pipeline already paid for Language Services; rebuild once here
  // so the project-types pass sees the post-base disk, then keep this session
  // for the caller if it wants cheap proof without another program build.
  const session = createCheckerSession(root);
  mark('program', t, { builds: session.builds, ok: session.ok });
  if (!session.ok) return { ok: false, reason: session.reason, before, stages, elapsedMs: Date.now() - t0 };

  t = Date.now();
  const project = runProjectTypesPass(session);
  writeMemoryToDisk(session);
  session.reloadFromDisk();
  const afterPass = proveProject(root, { lintOnly: true });
  process.stderr.write(`[proof] after project types lint ${afterPass.warnings}/${afterPass.errors}\n`);
  mark('projectTypes', t, {
    ...project.stats, indexSize: project.indexSize,
    warnings: afterPass.warnings, errors: afterPass.errors, files: afterPass.files,
  });

  t = Date.now();
  // Same Language Service as the project-types pass: reload disk, refresh
  // the diagnostic baseline, then rewrite remaining test `any` in context.
  session.reloadFromDisk();
  session.baseline = session.diagnosticsFor([]);
  session.baselineKeys = new Set(session.baseline.map(diagKey));
  const contextual = runContextualTestRewritePass({ root, session, commit: false });
  writeMemoryToDisk(session);
  session.reloadFromDisk();
  const afterContextual = proveProject(root, { lintOnly: true });
  process.stderr.write(`[proof] after contextual test rewrite lint ${afterContextual.warnings}/${afterContextual.errors}\n`);
  mark('contextualTestRewrite', t, {
    kept: contextual.kept, reverted: contextual.reverted,
    origin: contextual.origin,
    warnings: afterContextual.warnings, errors: afterContextual.errors, files: afterContextual.files,
  });

  t = Date.now();
  const after = proveProject(root, { suite: false });
  mark('proof', t, {
    warnings: after.warnings, errors: after.errors, typecheckOk: after.typecheckOk,
  });

  let suiteResult = null;
  if (suite) {
    t = Date.now();
    suiteResult = runFullSuite(root);
    mark('suite', t, suiteResult);
  }

  const remaining = remainingAny(session);
  const anyLeft = (after.diagnostics || []).filter((d) => d.ruleId === '@typescript-eslint/no-explicit-any').length;
  const elapsedMs = Date.now() - t0;
  const robotMs = estimateRobotMs(after.warnings, after.files);
  return {
    ok: after.errors === 0 && after.typecheckOk && (!suite || suiteResult?.ok),
    before, afterBase, afterPass, afterContextual, after, suite: suiteResult, base, project, contextual,
    remaining, anyLeft, stages, builds: session.builds,
    elapsedMs, robotEstimateMs: robotMs, projectedTotalMs: elapsedMs + robotMs,
    budgetMs: PIPELINE_BUDGET_MS,
    withinBudget: elapsedMs + robotMs <= PIPELINE_BUDGET_MS,
    origin: 'cursor/ciclo-tipos-projeto@ea831c2f + cursor/ciclo-testes@5b9e7a56',
  };
}
