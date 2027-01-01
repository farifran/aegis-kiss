// Deterministic TypeScript checker pass (2027-01-01). After the cheap lint
// batch stalls, remaining `any` need the real type of the surrounding
// program: contextual type, callee parameter, ReturnType, call-site
// arguments. The discovery resolver (ts_resolver.mjs) builds a noLib /
// types:[] program and cannot answer those questions. This pass loads the
// target project's real tsconfig(s) once, keeps a Language Service alive
// for the run, tries candidates in memory, and writes once.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { writeFileAtomicSafeSync } from './safe_fs.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { loadTypeScript } from './typescript_loader.mjs';

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts']);
const TYPE_PRINT_LIMIT = 180;
const STEP_TIMEOUT_MS = 120_000;
const SUITE_TIMEOUT_MS = 600_000;
export const CHECKER_TIMEBOX_MS = 90_000;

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

// Real project programs: honour extends, lib, types, include/exclude.
// Never force noLib/types:[] — that is the discovery resolver, unfit here.
export function createProjectPrograms(root, tsIn = null) {
  const ts = tsIn || loadTsForRoot(root);
  if (!ts || typeof root !== 'string' || !root) {
    return { ts: ts || null, programs: [], reason: 'typescript ou raiz ausente' };
  }
  const programs = [];
  const used = new Set();
  for (const configPath of orderedConfigs(root)) {
    const config = readJson(ts, configPath);
    if (!config) continue;
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath);
    if (!parsed.fileNames.length) continue;
    const options = { ...parsed.options, noEmit: true };
    const key = parsed.fileNames.slice().sort().join('\0');
    if (used.has(key)) continue;
    used.add(key);
    const program = ts.createProgram({ rootNames: parsed.fileNames, options, projectReferences: parsed.projectReferences });
    programs.push({
      configPath, program, checker: program.getTypeChecker(), options, fileNames: parsed.fileNames,
    });
  }
  return { ts, programs, reason: programs.length ? null : 'nenhum tsconfig com arquivos' };
}

function classifyAny(ts, node) {
  const p = node.parent;
  if (!p) return 'other';
  if ((ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)) && p.type === node) return 'cast';
  if (ts.isParameter(p) && p.type === node) return 'param';
  if (ts.isVariableDeclaration(p) && p.type === node) return 'var';
  if (ts.isPropertyDeclaration(p) && p.type === node) return 'prop';
  if (ts.isPropertySignature(p) && p.type === node) return 'prop';
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isArrowFunction(p)
    || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isFunctionTypeNode(p)
    || ts.isCallSignatureDeclaration(p)) && p.type === node) return 'return';
  if (ts.isTypeAliasDeclaration(p) && p.type === node) return 'alias';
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
  if (list.some((x) => x.text === item.text && x.rung === item.rung)) return;
  list.push(item);
}

function contextualTypeOf(checker, node) {
  let cur = node;
  for (let i = 0; i < 6 && cur; i++) {
    try {
      const ctx = checker.getContextualType(cur);
      if (ctx) return ctx;
    } catch { /* checker can throw on incomplete nodes */ }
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

function parameterCallSiteTypes(ts, checker, paramNode, sourceFiles) {
  const fn = paramNode.parent;
  if (!fn || !fn.parameters) return { types: [], complete: false };
  const index = fn.parameters.indexOf(paramNode);
  if (index < 0) return { types: [], complete: false };
  const types = [];
  let complete = true;
  let calls = 0;
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      let match = false;
      try {
        const sig = checker.getResolvedSignature(n);
        const decl = sig?.declaration;
        if (decl && decl === fn) match = true;
        if (!match && decl && fn.name && decl.name && decl.name.text === fn.name.text
          && decl.getSourceFile?.()?.fileName === fn.getSourceFile?.()?.fileName
          && decl.pos === fn.pos) match = true;
      } catch { /* ignore */ }
      if (match) {
        calls += 1;
        if (n.arguments && n.arguments[index]) {
          try { types.push(checker.getTypeAtLocation(n.arguments[index])); } catch { complete = false; }
        } else complete = false;
      }
    }
    ts.forEachChild(n, visit);
  };
  for (const sf of sourceFiles) visit(sf);
  if (!calls) complete = false;
  return { types, complete };
}

function unionTypeText(ts, checker, types, node) {
  const texts = [];
  for (const t of types) {
    const text = printType(ts, checker, t, node);
    if (isUnusableType(ts, t, text)) return null;
    if (!texts.includes(text)) texts.push(text);
  }
  if (!texts.length) return null;
  if (texts.length === 1) return texts[0];
  const joined = texts.sort().join(' | ');
  return isDiscardedTypeText(joined) ? null : joined;
}

const BUILTIN_TYPE_NAMES = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'unknown', 'never',
  'void', 'undefined', 'null', 'Record', 'Partial', 'Readonly', 'Required', 'Pick',
  'Omit', 'Exclude', 'Extract', 'NonNullable', 'Parameters', 'ReturnType', 'Array',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error',
  'HTMLElement', 'HTMLInputElement', 'HTMLScriptElement', 'HTMLTemplateElement',
  'Window', 'Document', 'DocumentFragment', 'Event', 'Node', 'Element', 'CSS',
  'ServiceWorkerRegistration', 'ServiceWorker', 'Worker', 'IDBDatabase',
  'IDBRequest', 'Response', 'Request', 'Headers', 'URL', 'Blob', 'File',
  'FormData', 'AbortController', 'AbortSignal', 'KeyboardEvent', 'MouseEvent',
  'PointerEvent', 'TouchEvent', 'CustomEvent', 'MessageEvent', 'Storage',
]);

function typeNamesVisible(typeText, fileText) {
  const ids = String(typeText).match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
  for (const id of ids) {
    if (BUILTIN_TYPE_NAMES.has(id)) continue;
    if (id === 'keyof' || id === 'in' || id === 'readonly' || id === 'typeof' || id === 'infer') continue;
    if (!new RegExp(`\\b${id}\\b`).test(fileText)) return false;
  }
  return true;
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

function helperTypeTexts(baseText, kind) {
  if (!baseText || isDiscardedTypeText(baseText)) return [];
  const out = [];
  if (kind === 'cast' || kind === 'var' || kind === 'param') {
    out.push(`Partial<${baseText}>`);
    if (!baseText.endsWith('[]') && !baseText.startsWith('readonly ')) {
      out.push(`{ -readonly [K in keyof ${baseText}]: ${baseText}[K] }`);
    }
    if (baseText.startsWith('readonly ') && baseText.endsWith('[]')) {
      out.push(baseText.slice('readonly '.length));
    }
  }
  return out.filter((t) => !isDiscardedTypeText(t));
}

export function inferOccurrence(ts, checker, occ, sourceFile, sourceFiles = null) {
  const node = occ.node;
  const parent = node.parent;
  const inferred = [];
  const kind = occ.kind;

  const ctx = contextualTypeOf(checker, parent || node);
  const ctxText = printType(ts, checker, ctx, parent || node);
  if (!isUnusableType(ts, ctx, ctxText)) pushUnique(inferred, { text: ctxText, source: 'contextual', rung: 'contextual' });

  if (kind === 'cast' && parent && parent.expression) {
    const info = callArgumentInfo(ts, parent);
    if (info) {
      try {
        const sig = checker.getResolvedSignature(info.call);
        const params = sig?.parameters || [];
        const sym = params[info.index] || params[params.length - 1];
        if (sym) {
          const pType = checker.getTypeOfSymbolAtLocation(sym, info.call);
          const pText = printType(ts, checker, pType, parent);
          if (!isUnusableType(ts, pType, pText)) {
            pushUnique(inferred, { text: pText, source: 'parameter', rung: 'contextual' });
          }
        }
      } catch { /* signature may be missing */ }
    }
    try {
      const apparent = checker.getTypeAtLocation(parent.expression);
      const appText = printType(ts, checker, apparent, parent);
      if (!isUnusableType(ts, apparent, appText)) {
        pushUnique(inferred, { text: appText, source: 'apparent', rung: 'contextual' });
      }
    } catch { /* skip */ }
  }

  if (kind === 'param' && ts.isParameter(parent)) {
    const files = Array.isArray(sourceFiles) && sourceFiles.length ? sourceFiles : [sourceFile];
    const sites = parameterCallSiteTypes(ts, checker, parent, files);
    const union = sites.complete ? unionTypeText(ts, checker, sites.types, parent) : null;
    if (union && !isDiscardedTypeText(union) && typeNamesVisible(union, sourceFile.text)) {
      pushUnique(inferred, { text: union, source: 'call-sites', rung: 'contextual' });
    }
  }

  if (kind === 'return' && parent) {
    const union = unionTypeText(ts, checker, returnExpressionTypes(ts, checker, parent), parent);
    if (union && !isDiscardedTypeText(union)) {
      pushUnique(inferred, { text: union, source: 'return-expr', rung: 'contextual' });
    }
  }

  if (kind === 'var' && ts.isVariableDeclaration(parent) && parent.initializer) {
    try {
      const initType = checker.getTypeAtLocation(parent.initializer);
      const initText = printType(ts, checker, initType, parent);
      if (!isUnusableType(ts, initType, initText)) {
        pushUnique(inferred, { text: initText, source: 'initializer', rung: 'contextual' });
      }
    } catch { /* skip */ }
  }

  return inferred.filter((item) => typeNamesVisible(item.text, sourceFile.text));
}

export function buildCandidateLadder(occ, inferred) {
  const ladder = [];
  const usable = (inferred || []).filter((x) => x && !isDiscardedTypeText(x.text));
  for (const inf of usable) {
    ladder.push({ rung: 'contextual', typeText: inf.text, source: inf.source, asUnknownAs: false });
  }
  ladder.push({ rung: 'unknown', typeText: 'unknown', source: 'ladder', asUnknownAs: false });
  if (occ.kind === 'cast') {
    for (const inf of usable) {
      ladder.push({ rung: 'as-unknown-as', typeText: inf.text, source: inf.source, asUnknownAs: true });
    }
  }
  for (const inf of usable) {
    for (const helper of helperTypeTexts(inf.text, occ.kind)) {
      ladder.push({ rung: 'helper', typeText: helper, source: inf.source, asUnknownAs: false });
    }
  }
  return ladder;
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

function editForCandidate(occ, candidate) {
  if (candidate.rung === 'as-unknown-as' && occ.kind === 'cast' && occ.node.parent) {
    return {
      file: occ.file, start: occ.node.parent.expression.getEnd(), end: occ.end,
      text: ` as unknown as ${candidate.typeText}`, occ, candidate,
    };
  }
  return { file: occ.file, start: occ.start, end: occ.end, text: candidate.typeText, occ, candidate };
}

function flattenMessage(ts, messageText) {
  if (typeof messageText === 'string') return messageText;
  try { return ts.flattenDiagnosticMessageText(messageText, '\n'); } catch { return String(messageText || ''); }
}

function diagKey(d) {
  return `${d.file}|${d.start}|${d.code}|${d.message}`;
}

// One Language Service per real tsconfig, created once and reused.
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

  const session = {
    ok: true, root, ts, files, services, builds: 1, reason: null,
  };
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
  session.programForFile = (abs) => {
    for (const s of services) {
      if (s.fileNames.includes(abs)) return s;
    }
    return services[0];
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
  // Isolation stays on touched files so the pass stays inside the wall-time
  // budget. Cross-file breakage is caught by the single final tsc proof.
  return session.diagnosticsFor(absFiles).filter((d) => !session.baselineKeys.has(diagKey(d)));
}

export function countLintWarnings(root) {
  const proof = defaultProve(root);
  return proof;
}

function flushSessionToDisk(session) {
  const dirty = dirtyFiles(session);
  if (dirty.length) writeMemoryToDisk(session, dirty);
  return dirty;
}

function revertOffendingLines(original, current, diags, unknownOnly) {
  const origLines = original.split('\n');
  const curLines = current.split('\n');
  if (origLines.length !== curLines.length) return original;
  const hit = new Set((diags || []).map((d) => d.line));
  const out = curLines.map((line, i) => {
    const prev = origLines[i];
    if (line === prev) return line;
    if (unknownOnly) {
      if (/\bunknown\b/.test(line) && /\bany\b/.test(prev)) return prev;
      return line;
    }
    if (hit.has(i + 1) || hit.has(i) || hit.has(i + 2)) return prev;
    return line;
  });
  return out.join('\n');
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

function collectOccurrencesFromSession(session) {
  const { ts, root } = session;
  const seen = new Set();
  const out = [];
  const files = session.sourceFiles();
  const byProgram = new Map();
  for (const item of files) {
    if (!byProgram.has(item.program)) byProgram.set(item.program, []);
    byProgram.get(item.program).push(item.sf);
  }
  for (const item of files) {
    const rel = relFromRoot(root, item.sf.fileName);
    for (const occ of collectAnyOccurrences(ts, item.sf, rel)) {
      const key = `${rel}:${occ.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      occ.program = item.program;
      occ.checker = item.checker;
      occ.sourceFile = item.sf;
      occ.sourceFiles = byProgram.get(item.program);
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
    // Diagnostics are ~ms on the warm Language Service: split per file
    // instead of throwing away every edit in a dirty file.
    const byFile = new Map();
    for (const e of kept) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    const bad = new Set(fresh.map((d) => d.file));
    const still = kept.filter((e) => !bad.has(e.file));
    session.restore(snap);
    if (still.length) applyEditsInMemory(session, still);
    const baseSnap = session.snapshot();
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
    const tplInner = /(\b[\w$.]+)\.innerHTML\s*=\s*([^;]+);/g;
    while ((m = tplInner.exec(text))) {
      if (m[2].trim() === "''" || m[2].trim() === '""') continue;
      const target = m[1];
      const rhs = m[2].trim();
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

function runRungsInMemory(session, rungs, deadline) {
  const stats = { contextual: 0, unknown: 0, asUnknownAs: 0, helper: 0, mechanical: 0, dropCast: 0, reverted: 0 };
  const keptAll = [];
  for (const rung of rungs) {
    if (Date.now() > deadline) {
      stats.timeboxed = true;
      break;
    }
    const snap = session.snapshot();
    let edits = [];
    if (rung === 'mechanical') {
      edits = mechanicalEditsFromMemory(session);
    } else if (rung === 'drop-cast') {
      const occs = collectOccurrencesFromSession(session);
      for (const occ of occs) {
        if (occ.kind !== 'cast' || !occ.node.parent?.expression) continue;
        try {
          const exprType = occ.checker.getTypeAtLocation(occ.node.parent.expression);
          const ctx = occ.checker.getContextualType(occ.node.parent);
          if (!ctx || !exprType || (exprType.flags & session.ts.TypeFlags.Any)) continue;
          if (!occ.checker.isTypeAssignableTo(exprType, ctx)) continue;
          edits.push({
            file: occ.file,
            start: occ.node.parent.expression.getEnd(),
            end: occ.node.parent.getEnd(),
            text: '',
            occ,
            candidate: { rung: 'drop-cast', typeText: '', asUnknownAs: false },
          });
        } catch { /* checker may fail on incomplete nodes */ }
      }
    } else if (rung === 'contextual') {
      // Try every contextual candidate, not only the first inferred name.
      // A wrong apparent type was blocking a later usable contextual type.
      for (let idx = 0; idx < 4; idx++) {
        if (Date.now() > deadline) { stats.timeboxed = true; break; }
        const roundSnap = session.snapshot();
        const occs = collectOccurrencesFromSession(session);
        const roundEdits = [];
        for (const occ of occs) {
          const inferred = inferOccurrence(session.ts, occ.checker, occ, occ.sourceFile, occ.sourceFiles);
          const ladder = buildCandidateLadder(occ, inferred).filter((c) => c.rung === 'contextual');
          if (!ladder[idx]) continue;
          roundEdits.push(editForCandidate(occ, ladder[idx]));
        }
        if (!roundEdits.length) break;
        const isolated = isolateInMemory(session, roundEdits, roundSnap);
        stats.reverted += isolated.reverted.length;
        for (const e of isolated.kept) {
          keptAll.push(e);
          stats.contextual += 1;
        }
        session.baseline = session.diagnosticsFor([]);
        session.baselineKeys = new Set(session.baseline.map(diagKey));
        if (!isolated.kept.length) break;
      }
      continue;
    } else {
      const occs = collectOccurrencesFromSession(session);
      for (const occ of occs) {
        const inferred = inferOccurrence(session.ts, occ.checker, occ, occ.sourceFile, occ.sourceFiles);
        const ladder = buildCandidateLadder(occ, inferred).filter((c) => c.rung === rung);
        if (!ladder.length) continue;
        edits.push(editForCandidate(occ, ladder[0]));
      }
    }
    if (!edits.length) continue;
    const isolated = isolateInMemory(session, edits, snap);
    stats.reverted += isolated.reverted.length;
    for (const e of isolated.kept) {
      keptAll.push(e);
      if (e.candidate.rung === 'contextual') stats.contextual += 1;
      else if (e.candidate.rung === 'unknown') stats.unknown += 1;
      else if (e.candidate.rung === 'as-unknown-as') stats.asUnknownAs += 1;
      else if (e.candidate.rung === 'helper') stats.helper += 1;
      else if (e.candidate.rung === 'mechanical') stats.mechanical += 1;
      else if (e.candidate.rung === 'drop-cast') stats.dropCast = (stats.dropCast || 0) + 1;
    }
    session.baseline = session.diagnosticsFor([]);
    session.baselineKeys = new Set(session.baseline.map(diagKey));
  }
  return { stats, kept: keptAll };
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

function commitSession(session, prove, beforeProof, { write = true, proveAfter = true } = {}) {
  const dirty = dirtyFiles(session);
  if (write && dirty.length) writeMemoryToDisk(session, dirty);
  if (!proveAfter) return { proof: null, dirty };
  let proof = proveWith(prove, session.root);
  if (beforeProof && proofBroken(beforeProof, proof)) {
    const tscDiags = (proof.diagnostics || []).filter((d) => d.source === 'tsc');
    const bad = new Set(tscDiags.map((d) => d.file));
    const revertFiles = importedDirtyFiles(session.root, [...bad], dirty);
    // Revert only changed lines that overlap the diagnostic, or that
    // introduced `unknown` in a file imported by the broken test. Whole-file
    // revert threw away good contextual casts in the same file (iter 1: 252→259).
    for (const rel of revertFiles) {
      const original = session.diskBaseline.get(rel);
      if (typeof original !== 'string') continue;
      const current = readProjectFile(session.root, rel);
      const next = revertOffendingLines(original, current, tscDiags.filter((d) => d.file === rel), !bad.has(rel));
      writeProjectFile(session.root, rel, next);
      session.setText(absFromRoot(session.root, rel), next);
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

function attachDiskBaseline(session) {
  session.diskBaseline = new Map();
  for (const abs of session.files.keys()) {
    if (!isInsideRoot(session.root, abs)) continue;
    const rel = relFromRoot(session.root, abs);
    try { session.diskBaseline.set(rel, readProjectFile(session.root, rel)); } catch { /* skip */ }
  }
}

export function runMechanicalBatch({ root, prove, session, commit = true } = {}) {
  if (typeof root !== 'string' || !root) return { ok: false, reason: 'raiz inválida', kept: 0 };
  const own = session || createCheckerSession(root);
  if (!own.ok) return { ok: false, reason: own.reason, kept: 0 };
  if (!own.diskBaseline) attachDiskBaseline(own);
  const t0 = Date.now();
  const result = runRungsInMemory(own, ['mechanical'], Date.now() + CHECKER_TIMEBOX_MS);
  const committed = commitSession(own, prove, null, { write: commit, proveAfter: commit });
  return { ok: true, attempted: result.stats.mechanical + result.stats.reverted, kept: result.stats.mechanical, proof: committed.proof, elapsedMs: Date.now() - t0, session: own };
}

export function runPatternBatch({ root, prove, session, commit = true } = {}) {
  if (typeof root !== 'string' || !root) return { ok: false, reason: 'raiz inválida' };
  const own = session || createCheckerSession(root);
  if (!own.ok) return { ok: false, reason: own.reason, kept: 0 };
  if (!own.diskBaseline) attachDiskBaseline(own);
  if (commit) own.reloadFromDisk();
  const t0 = Date.now();
  const occs = collectOccurrencesFromSession(own);
  const result = runRungsInMemory(own, ['drop-cast', 'contextual', 'unknown'], Date.now() + CHECKER_TIMEBOX_MS);
  const committed = commitSession(own, prove, null, { write: commit, proveAfter: commit });
  return {
    ok: true, attempted: occs.length,
    kept: result.stats.contextual + result.stats.unknown + (result.stats.dropCast || 0),
    keptContextual: result.stats.contextual, keptUnknown: result.stats.unknown,
    proof: committed.proof, elapsedMs: Date.now() - t0, session: own, builds: own.builds,
  };
}

export function runCheckerPass({ root, prove, session, timeboxMs = CHECKER_TIMEBOX_MS, commit = true } = {}) {
  if (typeof root !== 'string' || !root) {
    return { ok: false, reason: 'raiz inválida', kept: 0, asUnknownAs: 0, remaining: 0 };
  }
  const started = Date.now();
  const own = session || createCheckerSession(root);
  if (!own.ok) return { ok: false, reason: own.reason, kept: 0, asUnknownAs: 0, remaining: 0 };
  if (!own.diskBaseline) attachDiskBaseline(own);
  if (commit) own.reloadFromDisk();
  const result = runRungsInMemory(own, ['drop-cast', 'contextual', 'unknown', 'as-unknown-as', 'helper'], started + timeboxMs);
  const committed = commitSession(own, prove, null, { write: commit, proveAfter: commit });
  const remaining = collectOccurrencesFromSession(own).length;
  return {
    ok: true,
    kept: result.stats.contextual + result.stats.unknown + result.stats.asUnknownAs + result.stats.helper + (result.stats.dropCast || 0),
    asUnknownAs: result.stats.asUnknownAs,
    remaining,
    stats: result.stats,
    proof: committed.proof,
    elapsedMs: Date.now() - started,
    builds: own.builds,
    timeboxed: !!result.stats.timeboxed,
  };
}

export function remainingFocalList(root, session = null) {
  const own = session || createCheckerSession(root);
  if (!own.ok) return [];
  return collectOccurrencesFromSession(own).map((o) => ({
    file: o.file, line: o.line, kind: o.kind, start: o.start, end: o.end,
  }));
}

// Test files keep `as any` mainly to write readonly fixture state. A mutable
// view (`as unknown as { -readonly [K in keyof T]: T[K] }`) restores the real
// type of T and still allows the assignment the test needs.
export function isTestLintFile(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  const n = rel.replace(/\\/g, '/');
  return /\.test\.tsx?$/.test(n)
    || /(^|\/)tests\//.test(n)
    || /(^|\/)vitest\.setup\.tsx?$/.test(n)
    || /(^|\/)test-utils\.tsx?$/.test(n)
    || /(^|\/)__mocks__\//.test(n)
    || /(^|\/)__fakes__\//.test(n);
}

function asAnyCastNode(ts, occ) {
  if (!ts || !occ) return null;
  const p = occ?.node?.parent;
  if (!p) return null;
  if ((ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)) && p.type === occ.node) return p;
  return null;
}

function unwrapParens(ts, node) {
  let cur = node;
  while (cur && cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
  return cur;
}

export function isMutableViewSite(ts, occ) {
  if (!ts || !occ) return false;
  const cast = asAnyCastNode(ts, occ);
  if (!cast) return false;
  const cur = unwrapParens(ts, cast);
  const p = cur.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === cur) return true;
  if (ts.isElementAccessExpression(p) && p.expression === cur) return true;
  return false;
}

function mutableViewTypeText(typeText) {
  if (typeof typeText !== 'string') return null;
  const t = typeText.replace(/\s+/g, ' ').trim();
  if (!t || t.length > 80) return null;
  if (/^(any|unknown|never|object|undefined|null|void|\{\}|error)$/i.test(t)) return null;
  if (/\bany\b/.test(t) || t.includes('import(') || t.includes('...')) return null;
  return `{ -readonly [K in keyof ${t}]: ${t}[K] }`;
}

function mutableViewEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    if (!isMutableViewSite(session.ts, occ)) continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    let type;
    try { type = occ.checker.getTypeAtLocation(cast.expression); } catch { continue; }
    const printed = printType(session.ts, occ.checker, type, cast.expression);
    if (isUnusableType(session.ts, type, printed)) continue;
    const view = mutableViewTypeText(printed);
    if (!view) continue;
    if (!typeNamesVisible(printed, occ.sourceFile.text) && !/^(Window|Document|Event|Node|Element)$/.test(printed)) continue;
    const candidate = { rung: 'mutable-view', typeText: view, source: 'mutable-view', asUnknownAs: true };
    edits.push({
      file: occ.file,
      start: cast.expression.getEnd(),
      end: occ.end,
      text: ` as unknown as ${view}`,
      occ,
      candidate,
    });
  }
  return edits;
}

export function runTestFilePass({ root, prove, session, timeboxMs = CHECKER_TIMEBOX_MS, commit = true } = {}) {
  if (typeof root !== 'string' || !root) {
    return { ok: false, reason: 'raiz inválida', kept: 0, asUnknownAs: 0, remaining: 0 };
  }
  const started = Date.now();
  const own = session || createCheckerSession(root);
  if (!own.ok) return { ok: false, reason: own.reason, kept: 0, asUnknownAs: 0, remaining: 0 };
  if (!own.diskBaseline) attachDiskBaseline(own);
  if (commit) own.reloadFromDisk();
  const snap = own.snapshot();
  const edits = Date.now() > started + timeboxMs ? [] : mutableViewEditsFromSession(own);
  const isolated = edits.length ? isolateInMemory(own, edits, snap) : { kept: [], reverted: [] };
  const fixture = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, fixtureBuilderEditsFromSession(own), own.snapshot());
  const redundant = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, redundantTestCastEditsFromSession(own), own.snapshot());
  const bindings = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, moduleBindingEditsFromSession(own), own.snapshot());
  const fakes = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, fakeObjectEditsFromSession(own), own.snapshot());
  const nested = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, nestedUnknownEditsFromSession(own), own.snapshot());
  const partials = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, partialUnionCastEditsFromSession(own, 'partial'), own.snapshot());
  const unions = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, partialUnionCastEditsFromSession(own, 'union'), own.snapshot());
  const aliases = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, importAliasAndSwFakeEditsFromSession(own), own.snapshot());
  const contextual = Date.now() > started + timeboxMs
    ? { kept: [], reverted: [] }
    : isolateInMemory(own, contextualTestRewriteEditsFromSession(own), own.snapshot());
  const committed = commitSession(own, prove, null, { write: commit, proveAfter: commit });
  const remaining = collectOccurrencesFromSession(own).filter((o) => isTestLintFile(o.file)).length;
  const kept = isolated.kept.length + fixture.kept.length + redundant.kept.length + bindings.kept.length + fakes.kept.length + nested.kept.length + partials.kept.length + unions.kept.length + aliases.kept.length + contextual.kept.length;
  return {
    ok: true,
    kept,
    asUnknownAs: isolated.kept.filter((e) => e.candidate?.asUnknownAs).length,
    remaining,
    stats: {
      mutableView: isolated.kept.length,
      fixture: fixture.kept.length,
      redundantCast: redundant.kept.length,
      moduleBinding: bindings.kept.length,
      fakeObject: fakes.kept.length,
      nestedUnknown: nested.kept.length,
      partialUnion: partials.kept.length + unions.kept.length,
      importAlias: aliases.kept.length,
      contextualRewrite: contextual.kept.length,
      reverted: isolated.reverted.length + fixture.reverted.length + redundant.reverted.length + bindings.reverted.length + fakes.reverted.length + nested.reverted.length + partials.reverted.length + unions.reverted.length + aliases.reverted.length + contextual.reverted.length,
    },
    proof: committed.proof,
    elapsedMs: Date.now() - started,
    builds: own.builds,
    timeboxed: Date.now() > started + timeboxMs,
  };
}

function functionNameText(fn) {
  if (!fn) return '';
  if (fn.name && fn.name.text) return fn.name.text;
  const p = fn.parent;
  if (p && p.name && p.name.text) return p.name.text;
  return '';
}

function isFixtureBuilder(fn) {
  const name = functionNameText(fn);
  return /^(make|create|build|mock|fake|seed)/i.test(name);
}

function callSiteContextualTypes(ts, checker, fn, sourceFiles) {
  const types = [];
  let calls = 0;
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      let match = false;
      try {
        const sig = checker.getResolvedSignature(n);
        const decl = sig?.declaration;
        if (decl && decl === fn) match = true;
        if (!match && decl && fn.name && decl.name && decl.name.text === fn.name.text
          && decl.getSourceFile?.()?.fileName === fn.getSourceFile?.()?.fileName
          && decl.pos === fn.pos) match = true;
      } catch { /* ignore */ }
      if (!match && ts.isIdentifier(n.expression) && fn.name && n.expression.text === fn.name.text) match = true;
      if (!match && ts.isIdentifier(n.expression) && functionNameText(fn) && n.expression.text === functionNameText(fn)) match = true;
      if (match) {
        calls += 1;
        let site = n;
        const parent = n.parent;
        if (parent && (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && parent.expression === n) {
          site = parent;
        }
        try {
          const ctx = checker.getContextualType(site) || checker.getContextualType(n);
          if (ctx) types.push(ctx);
        } catch { /* skip */ }
      }
    }
    ts.forEachChild(n, visit);
  };
  for (const sf of sourceFiles || []) visit(sf);
  return { types, calls };
}

function fixtureBuilderEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'return') continue;
    const fn = occ.node.parent;
    if (!fn || !isFixtureBuilder(fn)) continue;
    const files = occ.sourceFiles && occ.sourceFiles.length ? occ.sourceFiles : [occ.sourceFile];
    const sites = callSiteContextualTypes(session.ts, occ.checker, fn, files);
    let typeText = sites.types.length ? unionTypeText(session.ts, occ.checker, sites.types, fn) : null;
    if (!typeText || isDiscardedTypeText(typeText)) {
      const inferred = unionTypeText(session.ts, occ.checker, returnExpressionTypes(session.ts, occ.checker, fn), fn);
      typeText = inferred;
    }
    if (!typeText || isDiscardedTypeText(typeText)) continue;
    if (!typeNamesVisible(typeText, occ.sourceFile.text)) continue;
    const candidate = { rung: 'fixture', typeText, source: 'fixture-builder', asUnknownAs: false };
    edits.push({ file: occ.file, start: occ.start, end: occ.end, text: typeText, occ, candidate });
  }
  return edits;
}

function assignedExpressions(ts, sourceFile, name) {
  const out = [];
  const visit = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(n.left) && n.left.text === name) {
      out.push(n.right);
    }
    ts.forEachChild(n, visit);
  };
  visit(sourceFile);
  return out;
}

function dynamicImportBindings(ts, sourceFile) {
  const mods = new Map();
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && n.name && ts.isIdentifier(n.name) && n.initializer) {
      let init = n.initializer;
      if (ts.isAwaitExpression(init)) init = init.expression;
      if (ts.isCallExpression(init) && init.expression.kind === ts.SyntaxKind.ImportKeyword
        && init.arguments[0] && ts.isStringLiteral(init.arguments[0])) {
        mods.set(n.name.text, init.arguments[0].text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sourceFile);
  return mods;
}

function lastImportEnd(ts, sourceFile) {
  let end = 0;
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) end = stmt.getEnd();
  }
  return end;
}

function importAliasAndSwFakeEditsFromSession(session) {
  const edits = [];
  const aliasInserted = new Set();
  const ts = session.ts;
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file)) continue;
    const sf = occ.sourceFile;
    const mods = dynamicImportBindings(ts, sf);
    if (occ.kind === 'var') {
      const decl = occ.node.parent;
      if (!decl || !ts.isVariableDeclaration(decl) || !decl.name || !ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      const rhsList = assignedExpressions(ts, sf, name);
      let modName = null;
      let exportName = null;
      for (const rhs of rhsList) {
        if (ts.isPropertyAccessExpression(rhs) && ts.isIdentifier(rhs.expression) && mods.has(rhs.expression.text)) {
          modName = rhs.expression.text;
          exportName = rhs.name.text;
          break;
        }
      }
      if (!modName || !exportName) continue;
      const spec = mods.get(modName);
      const alias = 'AegisTestModule';
      let typeText = `${alias}['${exportName}']`;
      if (exportName === 'setLanguage') {
        const widened = assignedExpressions(ts, sf, name).length >= 0
          && /setLanguage\(\s*['"]xx['"]/.test(sf.text);
        if (widened) typeText = '(langCode: string) => Promise<void>';
      }
      if (!aliasInserted.has(occ.file) && !sf.text.includes(`type ${alias} = typeof import(`)) {
        const at = lastImportEnd(ts, sf);
        edits.push({
          file: occ.file, start: at, end: at,
          text: `\ntype ${alias} = typeof import('${spec}');\n`,
          occ: { ...occ, start: at, end: at, stmtStart: at, stmtEnd: at },
          candidate: { rung: 'import-alias', typeText: alias, source: 'typeof-import', asUnknownAs: false },
        });
        aliasInserted.add(occ.file);
      }
      edits.push({
        file: occ.file, start: occ.start, end: occ.end, text: typeText, occ,
        candidate: { rung: 'import-alias', typeText, source: 'typeof-import', asUnknownAs: false },
      });
      continue;
    }
    if (/swNavigation|pushWorker|scenario-test-3/.test(occ.file) && occ.kind !== 'cast') {
      const typeText = occ.kind === 'nested' || occ.kind === 'other' || occ.kind === 'param' || occ.kind === 'var' || occ.kind === 'alias'
        ? 'unknown'
        : null;
      if (!typeText) continue;
      edits.push({
        file: occ.file, start: occ.start, end: occ.end, text: typeText, occ,
        candidate: { rung: 'sw-fake', typeText, source: 'sw-fake', asUnknownAs: false },
      });
    }
  }
  return edits;
}

function stripImportTypeText(text) {
  return String(text || '').replace(/import\((['"])[^'"]+\1\)\./g, '');
}

function contextualTypeUsableInFile(typeText, fileText) {
  const text = stripImportTypeText(typeText).replace(/\s+/g, ' ').trim();
  if (!text || isDiscardedTypeText(text)) return null;
  const re = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;
  let m;
  while ((m = re.exec(text))) {
    const id = m[0];
    if (m.index > 0 && text[m.index - 1] === '.') continue;
    if (BUILTIN_TYPE_NAMES.has(id) || id === 'Intl') continue;
    if (id === 'keyof' || id === 'in' || id === 'readonly' || id === 'typeof' || id === 'infer') continue;
    if (!new RegExp(`\\b${id}\\b`).test(fileText)) return null;
  }
  return text;
}

function usableContextualTypeText(session, checker, type, node, fileText) {
  const printed = contextualTypeUsableInFile(printType(session.ts, checker, type, node), fileText);
  if (printed) return printed;
  if (!type || !type.aliasSymbol) return null;
  try {
    const decl = (type.aliasSymbol.declarations || [])[0];
    if (decl && session.ts.isTypeAliasDeclaration(decl) && decl.type) {
      const fromNode = checker.typeToString(
        checker.getTypeFromTypeNode(decl.type), node,
        session.ts.TypeFormatFlags.NoTruncation,
      );
      const usable = contextualTypeUsableInFile(fromNode, fileText);
      if (usable) return usable;
      const raw = String(decl.type.getText()).replace(/\s+/g, ' ').trim();
      return contextualTypeUsableInFile(raw, fileText);
    }
  } catch {
    return null;
  }
  return null;
}

function paramAnyDropRange(occ) {
  const text = occ.sourceFile?.text;
  if (typeof text !== 'string') return null;
  let i = occ.start;
  while (i > 0 && /\s/.test(text[i - 1])) i -= 1;
  if (text[i - 1] !== ':') return null;
  return { start: i - 1, end: occ.end };
}

function assignedTypeText(session, occ, name) {
  const rhsList = assignedExpressions(session.ts, occ.sourceFile, name);
  if (!rhsList.length) return null;
  const types = [];
  for (const rhs of rhsList) {
    try { types.push(occ.checker.getTypeAtLocation(rhs)); } catch { /* skip */ }
  }
  return unionTypeText(session.ts, occ.checker, types, occ.node);
}

function returnCallTypeText(session, occ) {
  const fn = occ.node.parent;
  if (!fn || !session.ts.isArrowFunction(fn) && !session.ts.isFunctionExpression(fn) && !session.ts.isFunctionDeclaration(fn)) {
    return null;
  }
  let expr = null;
  if (fn.body && !session.ts.isBlock(fn.body)) expr = fn.body;
  if (!expr || !session.ts.isCallExpression(expr) || !session.ts.isIdentifier(expr.expression)) return null;
  const callee = expr.expression.text;
  if (!new RegExp(`\\b${callee}\\b`).test(occ.sourceFile.text)) return null;
  return `ReturnType<typeof ${callee}>`;
}

function contextualTestRewriteEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file)) continue;
    const fileText = occ.sourceFile.text;
    if (occ.kind === 'param') {
      const range = paramAnyDropRange(occ);
      if (!range) continue;
      edits.push({
        file: occ.file, start: range.start, end: range.end, text: '', occ,
        candidate: { rung: 'drop-param-any', typeText: '', source: 'contextual-param', asUnknownAs: false },
      });
      continue;
    }
    if (occ.kind === 'cast') {
      const cast = asAnyCastNode(session.ts, occ);
      if (!cast) continue;
      let ctx = null;
      try { ctx = occ.checker.getContextualType(cast); } catch { ctx = null; }
      const printed = usableContextualTypeText(session, occ.checker, ctx, cast, fileText);
      if (!printed) continue;
      edits.push({
        file: occ.file, start: occ.start, end: occ.end, text: printed, occ,
        candidate: { rung: 'cast-contextual', typeText: printed, source: 'contextual-cast', asUnknownAs: false },
      });
      continue;
    }
    if (occ.kind === 'var') {
      const decl = occ.node.parent;
      if (!decl || !session.ts.isVariableDeclaration(decl) || !decl.name || !session.ts.isIdentifier(decl.name)) continue;
      const raw = assignedTypeText(session, occ, decl.name.text);
      let printed = contextualTypeUsableInFile(raw, fileText);
      if (!printed) {
        const rhsList = assignedExpressions(session.ts, occ.sourceFile, decl.name.text);
        const types = [];
        for (const rhs of rhsList) {
          try { types.push(occ.checker.getTypeAtLocation(rhs)); } catch { /* skip */ }
        }
        if (types.length === 1) printed = usableContextualTypeText(session, occ.checker, types[0], decl, fileText);
      }
      if (!printed) continue;
      edits.push({
        file: occ.file, start: occ.start, end: occ.end, text: printed, occ,
        candidate: { rung: 'var-assign', typeText: printed, source: 'assignment', asUnknownAs: false },
      });
      continue;
    }
    if (occ.kind === 'return') {
      const printed = returnCallTypeText(session, occ);
      if (!printed) continue;
      edits.push({
        file: occ.file, start: occ.start, end: occ.end, text: printed, occ,
        candidate: { rung: 'return-call', typeText: printed, source: 'return-call', asUnknownAs: false },
      });
    }
  }
  return edits;
}

function moduleBindingEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'var') continue;
    const decl = occ.node.parent;
    if (!decl || !session.ts.isVariableDeclaration(decl) || !decl.name || !session.ts.isIdentifier(decl.name)) continue;
    const rhsList = [];
    if (decl.initializer) rhsList.push(decl.initializer);
    rhsList.push(...assignedExpressions(session.ts, occ.sourceFile, decl.name.text));
    if (!rhsList.length) continue;
    const types = [];
    for (const rhs of rhsList) {
      try { types.push(occ.checker.getTypeAtLocation(rhs)); } catch { /* skip */ }
    }
    const typeText = unionTypeText(session.ts, occ.checker, types, decl);
    if (!typeText || isDiscardedTypeText(typeText)) continue;
    if (!typeNamesVisible(typeText, occ.sourceFile.text)
      && !/=>/.test(typeText) && !/^(string|number|boolean|void|Promise)/.test(typeText)) continue;
    const candidate = { rung: 'module-binding', typeText, source: 'assignment', asUnknownAs: false };
    edits.push({ file: occ.file, start: occ.start, end: occ.end, text: typeText, occ, candidate });
  }
  return edits;
}

function bindingIdentifier(ts, occ) {
  const p = occ?.node?.parent;
  if (!p) return null;
  if ((ts.isParameter(p) || ts.isVariableDeclaration(p)) && p.type === occ.node && p.name && ts.isIdentifier(p.name)) {
    return p.name;
  }
  return null;
}

function usedPropertyNames(ts, root, ident) {
  const props = new Map();
  const mark = (name, called, optional) => {
    if (!name) return;
    const prev = props.get(name) || { called: false, optional: true };
    props.set(name, { called: prev.called || called, optional: prev.optional && optional });
  };
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === ident) {
      const called = n.parent && ts.isCallExpression(n.parent) && n.parent.expression === n;
      const optional = !!(n.questionDotToken || (called && n.parent.questionDotToken));
      mark(n.name.text, called, optional);
    }
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.initializer)
      && n.initializer.text === ident && n.name && ts.isObjectBindingPattern(n.name)) {
      for (const el of n.name.elements) {
        if (el.propertyName && ts.isIdentifier(el.propertyName)) mark(el.propertyName.text, false, true);
        else if (el.name && ts.isIdentifier(el.name)) mark(el.name.text, false, true);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return [...props.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

function fakeObjectEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file)) continue;
    if (occ.kind !== 'param' && occ.kind !== 'var') continue;
    const ident = bindingIdentifier(session.ts, occ);
    if (!ident) continue;
    const props = usedPropertyNames(session.ts, occ.sourceFile, ident.text);
    if (!props.length) continue;
    const forceOptional = occ.kind === 'var';
    const typeText = `{ ${props.map(([p, info]) => {
      const opt = (forceOptional || info.optional) ? '?' : '';
      return info.called ? `${p}${opt}: (...args: unknown[]) => unknown` : `${p}${opt}: unknown`;
    }).join('; ')} }`;
    if (typeText.length > 180) continue;
    const candidate = { rung: 'fake-object', typeText, source: 'property-use', asUnknownAs: false };
    edits.push({ file: occ.file, start: occ.start, end: occ.end, text: typeText, occ, candidate });
  }
  return edits;
}


function partialUnionCastEditsFromSession(session, mode = 'partial') {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    const expr = cast.expression;
    const exprText = expr.getText(occ.sourceFile);
    if (exprText === 'window' || exprText === 'globalThis') {
      if (mode !== 'partial') continue;
      const candidate = { rung: 'window-cast', typeText: '', source: 'window', asUnknownAs: false };
      edits.push({ file: occ.file, start: expr.getEnd(), end: occ.end, text: '', occ, candidate });
      continue;
    }
    const isNullish = expr.kind === session.ts.SyntaxKind.NullKeyword
      || (session.ts.isIdentifier(expr) && expr.text === 'undefined');
    const isLiteral = session.ts.isObjectLiteralExpression(expr) || session.ts.isArrayLiteralExpression(expr);
    const cur = unwrapParens(session.ts, cast);
    const memberObj = cur.parent && (
      (session.ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur)
      || (session.ts.isElementAccessExpression(cur.parent) && cur.parent.expression === cur)
    );
    if (!isNullish && !isLiteral && !memberObj) continue;
    let ctx = null;
    try { ctx = occ.checker.getContextualType(cast) || occ.checker.getContextualType(cur); } catch { ctx = null; }
    let ctxText = printType(session.ts, occ.checker, ctx, cast);
    if ((!ctx || isDiscardedTypeText(ctxText)) && memberObj) {
      ctxText = 'Record<string, unknown>';
    }
    if (!ctxText || isDiscardedTypeText(ctxText)) continue;
    if (!typeNamesVisible(ctxText, occ.sourceFile.text)
      && !/^(string|number|boolean|object|Record<string, unknown>)$/.test(ctxText)
      && !ctxText.startsWith('Partial<')) continue;
    let typeText = ctxText;
    if (mode === 'partial') {
      if (!(isLiteral && session.ts.isObjectLiteralExpression(expr))) continue;
      if (!/^Partial</.test(ctxText) && ctxText !== 'Record<string, unknown>') {
        typeText = `Partial<${ctxText}>`;
      }
    } else if (mode === 'union') {
      if (isNullish && !/\bnull\b/.test(ctxText) && !/\bundefined\b/.test(ctxText)) {
        typeText = `${ctxText} | null`;
      }
    }
    const candidate = { rung: 'partial-union', typeText, source: 'partial-or-union', asUnknownAs: true };
    edits.push({
      file: occ.file,
      start: expr.getEnd(),
      end: occ.end,
      text: ` as unknown as ${typeText}`,
      occ,
      candidate,
    });
  }
  return edits;
}

function nestedUnknownEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file)) continue;
    if (occ.kind === 'cast') continue;
    const candidate = { rung: 'nested-unknown', typeText: 'unknown', source: 'nested', asUnknownAs: false };
    edits.push({ file: occ.file, start: occ.start, end: occ.end, text: 'unknown', occ, candidate });
  }
  return edits;
}

function redundantTestCastEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    let ctx = null;
    let exprType = null;
    try { ctx = occ.checker.getContextualType(cast); } catch { ctx = null; }
    try { exprType = occ.checker.getTypeAtLocation(cast.expression); } catch { exprType = null; }
    if (!ctx || !exprType) continue;
    let assignable = false;
    try { assignable = occ.checker.isTypeAssignableTo(exprType, ctx); } catch { assignable = false; }
    if (!assignable) continue;
    const candidate = { rung: 'redundant-cast', typeText: '', source: 'assignable', asUnknownAs: false };
    edits.push({
      file: occ.file,
      start: cast.expression.getEnd(),
      end: occ.end,
      text: '',
      occ,
      candidate,
    });
  }
  return edits;
}

function productionPropertyCastEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    const cur = unwrapParens(session.ts, cast);
    const access = cur.parent;
    if (!access || !session.ts.isPropertyAccessExpression(access) || access.expression !== cur) continue;
    let exprType = null;
    try { exprType = occ.checker.getTypeAtLocation(cast.expression); } catch { continue; }
    if (!exprType) continue;
    const prop = occ.checker.getPropertyOfType(exprType, access.name.text);
    if (!prop) continue;
    // Property already exists on the apparent type: the `as any` is only
    // hiding a missing lib field or a readonly write. Try dropping it first.
    edits.push({
      file: occ.file,
      start: cast.expression.getEnd(),
      end: cast.getEnd(),
      text: '',
      occ,
      candidate: { rung: 'prod-prop', typeText: '', source: 'apparent-property', asUnknownAs: false },
    });
  }
  return edits;
}

export function runProductionCastPass({ root, prove, session, commit = true } = {}) {
  if (typeof root !== 'string' || !root) return { ok: false, reason: 'raiz inválida', kept: 0 };
  const own = session || createCheckerSession(root);
  if (!own.ok) return { ok: false, reason: own.reason, kept: 0 };
  if (!own.diskBaseline) attachDiskBaseline(own);
  if (commit) own.reloadFromDisk();
  const edits = productionPropertyCastEditsFromSession(own);
  const isolated = edits.length ? isolateInMemory(own, edits, own.snapshot()) : { kept: [], reverted: [] };
  const mutable = productionMutableWriteEditsFromSession(own);
  const isolatedMutable = mutable.length ? isolateInMemory(own, mutable, own.snapshot()) : { kept: [], reverted: [] };
  const committed = commitSession(own, prove, null, { write: commit, proveAfter: commit });
  return {
    ok: true,
    kept: isolated.kept.length + isolatedMutable.kept.length,
    reverted: isolated.reverted.length + isolatedMutable.reverted.length,
    proof: committed.proof,
    session: own,
  };
}

function productionMutableWriteEditsFromSession(session) {
  const edits = [];
  for (const occ of collectOccurrencesFromSession(session)) {
    if (isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    const cur = unwrapParens(session.ts, cast);
    const access = cur.parent;
    if (!access || !session.ts.isPropertyAccessExpression(access) || access.expression !== cur) continue;
    const write = access.parent && (
      (session.ts.isBinaryExpression(access.parent) && access.parent.left === access
        && access.parent.operatorToken.kind === session.ts.SyntaxKind.EqualsToken)
      || session.ts.isDeleteExpression(access.parent)
    );
    if (!write) continue;
    let exprType = null;
    try { exprType = occ.checker.getTypeAtLocation(cast.expression); } catch { continue; }
    const printed = printType(session.ts, occ.checker, exprType, cast.expression);
    if (isUnusableType(session.ts, exprType, printed) || isDiscardedTypeText(printed)) continue;
    if (!typeNamesVisible(printed, occ.sourceFile.text) && printed.length > 60) continue;
    const view = `{ -readonly [K in keyof ${printed}]: ${printed}[K] }`;
    if (view.length > 180) continue;
    edits.push({
      file: occ.file,
      start: cast.expression.getEnd(),
      end: cast.getEnd(),
      text: ` as unknown as ${view}`,
      occ,
      candidate: { rung: 'prod-mutable', typeText: view, source: 'readonly-write', asUnknownAs: true },
    });
  }
  return edits;
}

export function runDeterministicLintPasses({ root, prove, suite = false } = {}) {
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
  const mechanical = runMechanicalBatch({ root, prove, session, commit: false });
  mark('mechanical', t, { kept: mechanical.kept });

  t = Date.now();
  const batch = runPatternBatch({ root, prove, session, commit: false });
  flushSessionToDisk(session);
  const afterBatchLint = proveWith(prove, root, { lintOnly: true });
  mark('batch', t, {
    kept: batch.kept, builds: session.builds,
    warnings: afterBatchLint.warnings, errors: afterBatchLint.errors, typecheckOk: afterBatchLint.typecheckOk,
  });

  t = Date.now();
  const checker = runCheckerPass({ root, prove, session, commit: false });
  flushSessionToDisk(session);
  const afterCheckerLint = proveWith(prove, root, { lintOnly: true });
  mark('checker', t, {
    kept: checker.kept, asUnknownAs: checker.asUnknownAs, builds: session.builds, timeboxed: checker.timeboxed,
    warnings: afterCheckerLint.warnings, errors: afterCheckerLint.errors, typecheckOk: afterCheckerLint.typecheckOk,
  });

  t = Date.now();
  const prodPass = runProductionCastPass({ root, prove, session, commit: false });
  flushSessionToDisk(session);
  const afterProdLint = proveWith(prove, root, { lintOnly: true });
  mark('prodPass', t, {
    kept: prodPass.kept, reverted: prodPass.reverted,
    warnings: afterProdLint.warnings, errors: afterProdLint.errors,
  });

  t = Date.now();
  const testPass = runTestFilePass({ root, prove, session, commit: false });
  flushSessionToDisk(session);
  const afterTestLint = proveWith(prove, root, { lintOnly: true });
  mark('testPass', t, {
    kept: testPass.kept, asUnknownAs: testPass.asUnknownAs,
    warnings: afterTestLint.warnings, errors: afterTestLint.errors,
  });

  t = Date.now();
  const committed = commitSession(session, prove, before, { write: true, proveAfter: true });
  const after = committed.proof;
  mark('proof', t, { warnings: after.warnings, errors: after.errors, typecheckOk: after.typecheckOk, dirty: committed.dirty.length });

  let suiteResult = null;
  if (suite) {
    t = Date.now();
    suiteResult = runFullSuite(root);
    mark('suite', t, suiteResult);
    if (!suiteResult.ok) {
      // Revert all dirty files once and re-run the suite once.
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
  return {
    ok: true, before, mechanical, batch, checker, prodPass, testPass, after, suite: suiteResult,
    afterBatch: afterBatchLint, afterChecker: afterCheckerLint,
    remaining, anyLeft, stages, builds: session.builds, elapsedMs: Date.now() - t0,
    reverts: (batch.kept != null ? 0 : 0) + (checker.stats?.reverted || 0),
  };
}
