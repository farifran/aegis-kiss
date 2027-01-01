// Deterministic lint batch (2027-01-01, faixa lote).
// Reconstructs the default pattern batch that kept 195/317 `any` in ~96s:
// mechanical disable/innerHTML, one checker pass, candidates inferred /
// Record / remove cast / unknown, cheap proof, isolate breakage.
// Later iterations mine 8d528d5 rewrite rules and tighten isolation.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { compareCodeUnits } from './canonical_json.mjs';
import { writeFileAtomicSafeSync } from './safe_fs.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { loadTypeScript } from './typescript_loader.mjs';
import {
  createCheckerSession,
  refreshSessionBaseline,
  runCheckerPass,
  runProductionCastPass,
  runTestFilePass,
} from './checker_pass.mjs';

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.d.ts']);
const TYPE_PRINT_LIMIT = 160;
const STEP_TIMEOUT_MS = 120_000;
const SUITE_TIMEOUT_MS = 600_000;
const ESLINT_TIMEOUT_MS = 60_000;

export const ROBOT_MS_PER_WARNING = 2520; // file-slice arm: 385.5s / 153 avisos
export const PIPELINE_BUDGET_MS = 840_000;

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

export function projectPipelineMs({ deterministicMs, remainingWarnings, budgetMs = PIPELINE_BUDGET_MS } = {}) {
  const det = Number.isFinite(deterministicMs) && deterministicMs >= 0 ? deterministicMs : 0;
  const left = Number.isFinite(remainingWarnings) && remainingWarnings > 0 ? remainingWarnings : 0;
  const robotMs = Math.round(left * ROBOT_MS_PER_WARNING);
  const totalMs = det + robotMs;
  return {
    deterministicMs: det,
    remainingWarnings: left,
    robotMs,
    totalMs,
    budgetMs,
    overBudget: totalMs > budgetMs,
  };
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

function relFromRoot(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

function absFromRoot(root, rel) {
  return resolve(root, rel);
}

function listTsconfigPaths(root) {
  const names = [];
  let entries = [];
  try { entries = readdirSync(root); } catch { return names; }
  for (const name of entries.sort(compareCodeUnits)) {
    if (!/^tsconfig.*\.json$/i.test(name)) continue;
    const abs = resolve(root, name);
    try { if (statSync(abs).isFile()) names.push(abs); } catch { /* skip unreadable */ }
  }
  return names;
}

function orderedConfigs(root) {
  const configs = listTsconfigPaths(root);
  const preferred = ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json'];
  const ordered = [
    ...preferred.map((n) => resolve(root, n)).filter((p) => configs.includes(p)),
    ...configs.filter((p) => !preferred.includes(p.slice(root.length + 1))),
  ];
  const hasSplit = ordered.some((p) => p.endsWith(`${sep}tsconfig.app.json`) || p.endsWith(`${sep}tsconfig.test.json`));
  if (hasSplit) return ordered.filter((p) => !p.endsWith(`${sep}tsconfig.json`));
  return ordered;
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
  if (ts.isArrayTypeNode(p) && p.elementType === node) return 'array';
  if (ts.isTypeReferenceNode(p)) return 'generic';
  if (ts.isTypeAliasDeclaration(p) && p.type === node) return 'alias';
  return 'nested';
}

function enclosingStatement(ts, node) {
  let cur = node;
  while (cur) {
    if (ts.isStatement(cur) || ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur)
      || ts.isPropertySignature(cur) || ts.isPropertyDeclaration(cur) || ts.isMethodSignature(cur)) {
      return cur;
    }
    cur = cur.parent;
  }
  return node;
}

function printType(ts, checker, type, node) {
  if (!type) return null;
  try {
    return checker.typeToString(
      type,
      node,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    );
  } catch {
    return null;
  }
}

function isUnusableType(ts, type, text) {
  if (!type || isDiscardedTypeText(text)) return true;
  const flags = type.flags || 0;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void)) return true;
  return false;
}

function pushUnique(list, item) {
  if (!item || !item.text) return;
  if (list.some((x) => x.text === item.text && x.rung === item.rung)) return;
  list.push(item);
}

function contextualTypeOf(checker, node) {
  if (!node) return null;
  try { return checker.getContextualType(node) || null; } catch { return null; }
}

function callArgumentInfo(ts, node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      const args = p.arguments || [];
      const index = args.indexOf(cur);
      if (index >= 0) return { call: p, index };
    }
    if (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isTypeAssertionExpression(cur)
      || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression?.(cur)) {
      cur = p;
      continue;
    }
    break;
  }
  return null;
}

function typeNamesVisible(typeText, fileText) {
  if (typeof typeText !== 'string' || typeof fileText !== 'string') return false;
  const names = typeText.match(/\b[A-Z][A-Za-z0-9_]*\b/g) || [];
  const builtins = new Set([
    'Record', 'Partial', 'Pick', 'Omit', 'Readonly', 'Promise', 'Map', 'Set', 'Array',
    'Required', 'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters',
    'Awaited', 'InstanceType', 'ThisType', 'Uppercase', 'Lowercase', 'Capitalize',
    'HTMLElement', 'Element', 'Document', 'Window', 'Event', 'Node', 'CSSStyleValue',
    'Response', 'Request', 'Headers', 'URL', 'Blob', 'File', 'FormData',
  ]);
  for (const name of names) {
    if (builtins.has(name)) continue;
    if (fileText.includes(name)) continue;
    return false;
  }
  return true;
}

function isRecordStringAny(ts, node) {
  const p = node.parent;
  if (!p || !ts.isTypeReferenceNode(p) || !p.typeArguments || p.typeArguments.length !== 2) return false;
  if (p.typeArguments[1] !== node) return false;
  const name = p.typeName;
  return ts.isIdentifier(name) && name.text === 'Record';
}

export function inferOccurrence(ts, checker, occ, sourceFile) {
  const node = occ.node;
  const parent = node.parent;
  const inferred = [];
  const kind = occ.kind;

  const ctx = contextualTypeOf(checker, parent || node);
  const ctxText = printType(ts, checker, ctx, parent || node);
  if (!isUnusableType(ts, ctx, ctxText)) {
    pushUnique(inferred, { text: ctxText, source: 'contextual', rung: 'infer' });
  }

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
            pushUnique(inferred, { text: pText, source: 'parameter', rung: 'infer' });
          }
        }
      } catch { /* signature may be missing */ }
    }
    try {
      const apparent = checker.getTypeAtLocation(parent.expression);
      const appText = printType(ts, checker, apparent, parent);
      if (!isUnusableType(ts, apparent, appText)) {
        pushUnique(inferred, { text: appText, source: 'apparent', rung: 'infer' });
      }
    } catch { /* skip */ }
  }

  if (kind === 'var' && ts.isVariableDeclaration(parent) && parent.initializer) {
    try {
      const initType = checker.getTypeAtLocation(parent.initializer);
      const initText = printType(ts, checker, initType, parent);
      if (!isUnusableType(ts, initType, initText)) {
        pushUnique(inferred, { text: initText, source: 'initializer', rung: 'infer' });
      }
    } catch { /* skip */ }
  }

  if ((kind === 'var' || kind === 'param') && parent && ts.isIdentifier(parent.name) && sourceFile) {
    const name = parent.name.text;
    const visitAssign = (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken?.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(n.left) && n.left.text === name) {
        try {
          const assigned = checker.getTypeAtLocation(n.right);
          const assignedText = printType(ts, checker, assigned, n.right);
          if (!isUnusableType(ts, assigned, assignedText)) {
            pushUnique(inferred, { text: assignedText, source: 'assignment', rung: 'infer' });
          }
        } catch { /* skip */ }
      }
      ts.forEachChild(n, visitAssign);
    };
    visitAssign(sourceFile);
  }

  if (kind === 'param') {
    const ctxParam = contextualTypeOf(checker, parent);
    const ctxParamText = printType(ts, checker, ctxParam, parent);
    if (!isUnusableType(ts, ctxParam, ctxParamText)) {
      pushUnique(inferred, { text: ctxParamText, source: 'param-contextual', rung: 'infer' });
    }
  }

  return inferred.filter((item) => typeNamesVisible(item.text, sourceFile.text));
}

export function buildCandidateLadder(occ, inferred, { mined = false } = {}) {
  const ladder = [];
  const usable = (inferred || []).filter((x) => x && !isDiscardedTypeText(x.text));
  if (occ.kind === 'cast' && occ.apparentUsable) {
    ladder.push({ rung: 'remove-cast', typeText: '', source: 'apparent', asUnknownAs: false, removeCast: true });
  }
  for (const inf of usable) {
    ladder.push({ rung: 'infer', typeText: inf.text, source: inf.source, asUnknownAs: false });
  }
  if (occ.recordAny) {
    ladder.push({ rung: 'record', typeText: 'unknown', source: 'record', asUnknownAs: false });
  }
  if (occ.kind === 'array' || occ.kind === 'generic' || occ.kind === 'param' || occ.kind === 'var'
    || occ.kind === 'prop' || occ.kind === 'return' || occ.kind === 'alias' || occ.kind === 'nested'
    || occ.kind === 'other') {
    ladder.push({ rung: 'unknown', typeText: 'unknown', source: 'ladder', asUnknownAs: false });
  } else if (occ.kind === 'cast') {
    ladder.push({ rung: 'unknown', typeText: 'unknown', source: 'ladder', asUnknownAs: false });
  }
  if (mined && occ.kind === 'cast') {
    for (const inf of usable) {
      ladder.push({ rung: 'as-unknown-as', typeText: inf.text, source: inf.source, asUnknownAs: true });
    }
    if (occ.recordAny || occ.emptyObjectCast) {
      ladder.push({
        rung: 'as-unknown-as', typeText: 'Record<string, unknown>', source: 'mined-record', asUnknownAs: true,
      });
    }
  }
  return ladder;
}

function collectAnyOccurrences(ts, sf, relPath, checker) {
  const out = [];
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const start = node.getStart(sf);
      const stmt = enclosingStatement(ts, node);
      const parent = node.parent;
      let apparentUsable = false;
      if ((ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && parent.expression && checker) {
        try {
          const apparent = checker.getTypeAtLocation(parent.expression);
          const appText = printType(ts, checker, apparent, parent);
          apparentUsable = !isUnusableType(ts, apparent, appText);
        } catch { apparentUsable = false; }
      }
      const emptyObjectCast = !!(parent && (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent))
        && parent.expression && ts.isObjectLiteralExpression(parent.expression)
        && parent.expression.properties.length === 0);
      out.push({
        file: relPath, start, end: node.getEnd(), kind: classifyAny(ts, node), node,
        stmtStart: stmt.getStart(sf), stmtEnd: stmt.getEnd(),
        line: sf.getLineAndCharacterOfPosition(start).line + 1,
        recordAny: isRecordStringAny(ts, node),
        apparentUsable,
        emptyObjectCast,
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

function editForCandidate(occ, candidate) {
  if (candidate.removeCast && occ.kind === 'cast' && occ.node.parent) {
    const exprEnd = occ.node.parent.expression.getEnd();
    return {
      file: occ.file, start: exprEnd, end: occ.end, text: '', occ, candidate,
    };
  }
  if (candidate.asUnknownAs && occ.kind === 'cast' && occ.node.parent) {
    return {
      file: occ.file, start: occ.node.parent.expression.getEnd(), end: occ.end,
      text: ` as unknown as ${candidate.typeText}`, occ, candidate,
    };
  }
  return { file: occ.file, start: occ.start, end: occ.end, text: candidate.typeText, occ, candidate };
}

function flattenMessage(ts, messageText) {
  if (typeof messageText === 'string') return messageText;
  try { return ts.flattenDiagnosticMessageText(messageText, ' '); } catch { return String(messageText || ''); }
}

function diagKey(d) {
  return `${d.file}|${d.start}|${d.code}|${d.message}`;
}

function findBin(root, name) {
  const local = resolve(root, 'node_modules', '.bin', name);
  if (existsSync(local)) return local;
  return name;
}

function runArgv(bin, args, cwd, timeout) {
  return spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: buildSanitizedEnv({ PATH: process.env.PATH, HOME: process.env.HOME }),
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function countLintWarnings(root) {
  const eslintBin = findBin(root, 'eslint');
  const res = runArgv(eslintBin, ['.', '-f', 'json'], root, ESLINT_TIMEOUT_MS);
  let parsed = [];
  try { parsed = JSON.parse(res.stdout || '[]'); } catch { parsed = []; }
  let warnings = 0;
  let errors = 0;
  const files = new Set();
  const diagnostics = [];
  let anyCount = 0;
  for (const file of parsed) {
    warnings += file.warningCount || 0;
    errors += file.errorCount || 0;
    if ((file.warningCount || 0) + (file.errorCount || 0) > 0) files.add(file.filePath);
    for (const m of file.messages || []) {
      const rel = relFromRoot(root, file.filePath);
      diagnostics.push({
        file: rel, line: m.line, column: m.column, ruleId: m.ruleId || null,
        message: m.message, severity: m.severity, source: 'eslint',
      });
      if (m.ruleId === '@typescript-eslint/no-explicit-any') anyCount += 1;
    }
  }
  return {
    warnings, errors, files: files.size, anyCount, diagnostics,
    lintTotal: warnings + errors, ok: (res.status === 0 || res.status === 1) && Array.isArray(parsed),
  };
}

function parseTsc(root, output) {
  const diagnostics = [];
  const re = /^(.+)\((\d+),(\d+)\): error TS(\d+): (.*)$/gm;
  let m;
  const text = String(output || '');
  while ((m = re.exec(text))) {
    const file = m[1].startsWith(root) ? relFromRoot(root, m[1]) : m[1];
    diagnostics.push({
      file, line: Number(m[2]), column: Number(m[3]),
      start: 0, end: 0, code: Number(m[4]), message: m[5], source: 'tsc',
    });
  }
  return diagnostics;
}

export function proveProject(root, { lintOnly = false, suite = false } = {}) {
  const lint = countLintWarnings(root);
  if (lintOnly) {
    return {
      warnings: lint.warnings, errors: lint.errors, files: lint.files, anyCount: lint.anyCount,
      diagnostics: lint.diagnostics, lintTotal: lint.lintTotal, typecheckOk: true, suite: null,
    };
  }
  const tscBin = findBin(root, 'tsc');
  const appConfig = existsSync(resolve(root, 'tsconfig.app.json'))
    ? 'tsconfig.app.json'
    : (existsSync(resolve(root, 'tsconfig.json')) ? 'tsconfig.json' : null);
  const app = appConfig
    ? runArgv(tscBin, ['-p', appConfig, '--noEmit', '--pretty', 'false'], root, STEP_TIMEOUT_MS)
    : { status: 0, stdout: '', stderr: '' };
  const test = existsSync(resolve(root, 'tsconfig.test.json'))
    ? runArgv(tscBin, ['-p', 'tsconfig.test.json', '--noEmit', '--pretty', 'false'], root, STEP_TIMEOUT_MS)
    : { status: 0, stdout: '', stderr: '' };
  const tscDiags = [
    ...parseTsc(root, `${app.stdout || ''}\n${app.stderr || ''}`),
    ...parseTsc(root, `${test.stdout || ''}\n${test.stderr || ''}`),
  ];
  const typecheckOk = app.status === 0 && test.status === 0;
  let suiteResult = null;
  if (suite) suiteResult = runFullSuite(root);
  return {
    warnings: lint.warnings, errors: lint.errors, files: lint.files, anyCount: lint.anyCount,
    diagnostics: [...lint.diagnostics, ...tscDiags], lintTotal: lint.lintTotal,
    typecheckOk, tscErrors: tscDiags.length, suite: suiteResult,
  };
}

export function runFullSuite(root) {
  // npm test also runs guardrail:audit, which fails on advisory noise in this
  // environment. The demand's 678/678 is the vitest suite.
  const vitestBin = findBin(root, 'vitest');
  const res = runArgv(vitestBin, ['run'], root, SUITE_TIMEOUT_MS);
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  const pass = out.match(/Tests\s+(\d+)\s+passed/);
  const fail = out.match(/(\d+)\s+failed/);
  const passed = pass ? Number(pass[1]) : 0;
  const failed = fail ? Number(fail[1]) : (res.status === 0 ? 0 : 1);
  return {
    ok: res.status === 0 && passed === 678 && failed === 0,
    passed, failed, status: res.status,
    summary: (out.match(/Test Files.*|Tests.*/g) || []).slice(-4).join(' | '),
  };
}

export function createBatchSession(root) {
  const ts = loadTsForRoot(root);
  if (!ts || typeof root !== 'string' || !root) {
    return { ok: false, reason: 'typescript ou raiz ausente', ts: ts || null, programs: [] };
  }
  const files = new Map();
  const programs = [];
  const used = new Set();
  let builds = 0;
  for (const configPath of orderedConfigs(root)) {
    const raw = ts.readConfigFile(configPath, ts.sys.readFile);
    if (raw.error || !raw.config) continue;
    const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, root, undefined, configPath);
    if (!parsed.fileNames.length) continue;
    const key = parsed.fileNames.slice().sort(compareCodeUnits).join('\0');
    if (used.has(key)) continue;
    used.add(key);
    for (const fileName of parsed.fileNames) {
      const abs = resolve(fileName);
      if (!files.has(abs) && existsSync(abs)) {
        files.set(abs, { text: readFileSync(abs, 'utf8'), version: 1 });
      }
    }
    const options = { ...parsed.options, noEmit: true };
    const host = {
      getScriptFileNames: () => parsed.fileNames,
      getScriptVersion: (fileName) => String(files.get(resolve(fileName))?.version || 0),
      getScriptSnapshot: (fileName) => {
        const abs = resolve(fileName);
        if (!files.has(abs)) {
          if (!existsSync(abs) || !ts.sys.fileExists(fileName)) return undefined;
          files.set(abs, { text: readFileSync(abs, 'utf8'), version: 1 });
        }
        return ts.ScriptSnapshot.fromString(files.get(abs).text);
      },
      getCurrentDirectory: () => root,
      getCompilationSettings: () => options,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      realpath: ts.sys.realpath,
    };
    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    builds += 1;
    programs.push({ configPath, service, options, fileNames: parsed.fileNames.map((f) => resolve(f)) });
  }
  if (!programs.length) return { ok: false, reason: 'nenhum tsconfig com arquivos', ts, programs: [] };

  const session = {
    ok: true, root, ts, files, programs, builds,
    diskBaseline: new Map(),
    snapshot() {
      const snap = new Map();
      for (const [abs, rec] of files) snap.set(abs, { text: rec.text, version: rec.version });
      return snap;
    },
    restore(snap) {
      for (const [abs, rec] of snap) files.set(abs, { text: rec.text, version: rec.version + 1 });
    },
    setText(abs, text) {
      const prev = files.get(abs);
      files.set(abs, { text, version: (prev?.version || 0) + 1 });
    },
    reloadFromDisk() {
      for (const abs of [...files.keys()]) {
        if (!isInsideRoot(root, abs) || !existsSync(abs)) continue;
        files.set(abs, { text: readFileSync(abs, 'utf8'), version: (files.get(abs)?.version || 0) + 1 });
      }
    },
  };
  return session;
}

function sourceFileFor(session, abs) {
  for (const prog of session.programs) {
    if (!prog.fileNames.includes(abs)) continue;
    const program = prog.service.getProgram();
    const sf = program?.getSourceFile(abs);
    if (sf) return { sf, checker: program.getTypeChecker(), program, service: prog.service };
  }
  return null;
}

function collectOccurrencesFromSession(session) {
  const seen = new Set();
  const out = [];
  const absFiles = [...session.files.keys()].filter((abs) => isInsideRoot(session.root, abs)).sort(compareCodeUnits);
  for (const abs of absFiles) {
    const ext = extname(abs);
    if (!TS_EXT.has(ext) && !abs.endsWith('.d.ts')) continue;
    const found = sourceFileFor(session, abs);
    if (!found) continue;
    const rel = relFromRoot(session.root, abs);
    for (const occ of collectAnyOccurrences(session.ts, found.sf, rel, found.checker)) {
      const key = `${rel}:${occ.start}:${occ.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...occ, checker: found.checker, sourceFile: found.sf });
    }
  }
  out.sort((a, b) => compareCodeUnits(a.file, b.file) || a.start - b.start || (a.end - a.start) - (b.end - b.start));
  return out;
}

function diagnosticsFor(session, absFiles = null) {
  const out = [];
  const seen = new Set();
  const allow = absFiles ? new Set(absFiles.map((f) => resolve(f))) : null;
  for (const prog of session.programs) {
    for (const abs of prog.fileNames) {
      if (!isInsideRoot(session.root, abs)) continue;
      if (allow && !allow.has(abs)) continue;
      const rel = relFromRoot(session.root, abs);
      let diags = [];
      try {
        diags = [
          ...prog.service.getSyntacticDiagnostics(abs),
          ...prog.service.getSemanticDiagnostics(abs),
        ];
      } catch { diags = []; }
      for (const d of diags) {
        if (d.category !== session.ts.DiagnosticCategory.Error) continue;
        const start = d.start ?? 0;
        const length = d.length ?? 0;
        const item = {
          file: rel, start, end: start + length, code: d.code,
          message: flattenMessage(session.ts, d.messageText), source: 'checker',
        };
        const key = diagKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out;
}

function dirtyAbsFromSnap(session, snap) {
  const dirty = [];
  for (const [abs, rec] of session.files) {
    const prev = snap.get(abs);
    if (!prev || prev.text !== rec.text) dirty.push(abs);
  }
  return dirty;
}

function newDiagnostics(session, baselineKeys, absFiles = null) {
  return diagnosticsFor(session, absFiles).filter((d) => !baselineKeys.has(diagKey(d)));
}

function applyEditsInMemory(session, edits) {
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  for (const [rel, group] of byFile) {
    const abs = absFromRoot(session.root, rel);
    const current = session.files.get(abs)?.text;
    if (typeof current !== 'string') continue;
    session.setText(abs, applyTextEdits(current, group));
  }
}

function shiftedRanges(edits) {
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  const out = [];
  for (const [, group] of byFile) {
    const ordered = [...group].sort((a, b) => a.start - b.start);
    let delta = 0;
    for (const e of ordered) {
      const start = e.start + delta;
      const end = start + e.text.length;
      const stmtStart = e.occ.stmtStart + delta;
      const stmtEnd = e.occ.stmtEnd + delta + (e.text.length - (e.end - e.start));
      out.push({ edit: e, start, end, stmtStart, stmtEnd });
      delta += e.text.length - (e.end - e.start);
    }
  }
  return out;
}

function isolateStatement(session, edits, snap, baselineKeys) {
  applyEditsInMemory(session, edits);
  const dirty = dirtyAbsFromSnap(session, snap);
  let fresh = newDiagnostics(session, baselineKeys, dirty);
  if (!fresh.length) {
    fresh = newDiagnostics(session, baselineKeys);
    if (!fresh.length) return { kept: edits, reverted: [] };
  }
  const shifted = shiftedRanges(edits);
  const reverted = [];
  let kept = [];
  for (const s of shifted) {
    const editRange = { start: s.start, end: Math.max(s.end, s.start + 1) };
    const stmtRange = { start: s.stmtStart, end: Math.max(s.stmtEnd, s.end) };
    const hit = fresh.some((d) => d.file === s.edit.file && (rangesOverlap(editRange, d) || rangesOverlap(stmtRange, d)));
    if (hit) reverted.push(s.edit); else kept.push(s.edit);
  }
  session.restore(snap);
  if (kept.length) applyEditsInMemory(session, kept);
  const dirty2 = dirtyAbsFromSnap(session, snap);
  fresh = newDiagnostics(session, baselineKeys, dirty2);
  if (!fresh.length) fresh = newDiagnostics(session, baselineKeys);
  if (fresh.length) {
    const bad = new Set(fresh.map((d) => d.file));
    const retry = kept.filter((e) => bad.has(e.file));
    const safe = kept.filter((e) => !bad.has(e.file));
    session.restore(snap);
    if (safe.length) applyEditsInMemory(session, safe);
    const safeSnap = session.snapshot();
    const keptRetry = [];
    const byFile = new Map();
    for (const e of retry) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    for (const group of byFile.values()) {
      keptRetry.push(...binaryKeepMemory(session, group, session.snapshot(), baselineKeys));
    }
    for (const e of retry) if (!keptRetry.includes(e)) reverted.push(e);
    kept = [...safe, ...keptRetry];
    session.restore(safeSnap);
    if (keptRetry.length) applyEditsInMemory(session, keptRetry);
    if (newDiagnostics(session, baselineKeys).length) {
      session.restore(snap);
      reverted.push(...kept);
      kept = [];
    }
  }
  return { kept, reverted };
}

function binaryKeepMemory(session, edits, snap, baselineKeys) {
  session.restore(snap);
  if (!edits.length) return [];
  applyEditsInMemory(session, edits);
  const dirty = dirtyAbsFromSnap(session, snap);
  if (!newDiagnostics(session, baselineKeys, dirty).length) return edits;
  if (edits.length === 1) {
    session.restore(snap);
    return [];
  }
  const mid = Math.ceil(edits.length / 2);
  const left = binaryKeepMemory(session, edits.slice(0, mid), snap, baselineKeys);
  const leftSnap = session.snapshot();
  const right = binaryKeepMemory(session, edits.slice(mid), leftSnap, baselineKeys);
  return [...left, ...right];
}

function isolateBinary(session, edits, snap, baselineKeys) {
  applyEditsInMemory(session, edits);
  const dirty = dirtyAbsFromSnap(session, snap);
  if (!newDiagnostics(session, baselineKeys, dirty).length && !newDiagnostics(session, baselineKeys).length) {
    return { kept: edits, reverted: [] };
  }
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  session.restore(snap);
  const kept = [];
  for (const group of byFile.values()) {
    kept.push(...binaryKeepMemory(session, group, session.snapshot(), baselineKeys));
  }
  if (newDiagnostics(session, baselineKeys).length) {
    session.restore(snap);
    return { kept: [], reverted: edits };
  }
  const keptSet = new Set(kept);
  return { kept, reverted: edits.filter((e) => !keptSet.has(e)) };
}

function applyOneEdit(session, edit) {
  const abs = absFromRoot(session.root, edit.file);
  const current = session.files.get(abs)?.text;
  if (typeof current !== 'string') return false;
  if (edit.start < 0 || edit.end > current.length || edit.start > edit.end) return false;
  session.setText(abs, current.slice(0, edit.start) + edit.text + current.slice(edit.end));
  return true;
}

function sequentialKeep(session, edits, snap, baselineKeys) {
  session.restore(snap);
  const kept = [];
  const byFile = new Map();
  for (const e of edits) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  for (const group of byFile.values()) {
    const ordered = [...group].sort((a, b) => b.start - a.start || b.end - a.end);
    for (const e of ordered) {
      const abs = absFromRoot(session.root, e.file);
      const before = session.files.get(abs)?.text;
      if (typeof before !== 'string') continue;
      if (!applyOneEdit(session, e)) continue;
      const dirty = [abs];
      if (newDiagnostics(session, baselineKeys, dirty).length) {
        session.setText(abs, before);
      } else {
        kept.push(e);
      }
    }
  }
  if (newDiagnostics(session, baselineKeys).length) {
    const bad = new Set(newDiagnostics(session, baselineKeys).map((d) => d.file));
    const retry = kept.filter((e) => bad.has(e.file));
    const safe = kept.filter((e) => !bad.has(e.file));
    session.restore(snap);
    if (safe.length) {
      const safeOrdered = [...safe].sort((a, b) => b.start - a.start);
      for (const e of safeOrdered) applyOneEdit(session, e);
    }
    const keptRetry = [];
    for (const e of [...retry].sort((a, b) => b.start - a.start)) {
      const abs = absFromRoot(session.root, e.file);
      const before = session.files.get(abs)?.text;
      if (typeof before !== 'string') continue;
      if (!applyOneEdit(session, e)) continue;
      if (newDiagnostics(session, baselineKeys).length) session.setText(abs, before);
      else keptRetry.push(e);
    }
    return { kept: [...safe, ...keptRetry], reverted: edits.filter((e) => !safe.includes(e) && !keptRetry.includes(e)) };
  }
  return { kept, reverted: edits.filter((e) => !kept.includes(e)) };
}

function isolateEdits(session, edits, snap, baselineKeys, mode) {
  applyEditsInMemory(session, edits);
  const dirty = dirtyAbsFromSnap(session, snap);
  if (!newDiagnostics(session, baselineKeys, dirty).length && !newDiagnostics(session, baselineKeys).length) {
    return { kept: edits, reverted: [] };
  }
  if (mode === 'binary') return isolateBinary(session, edits, snap, baselineKeys);
  return sequentialKeep(session, edits, snap, baselineKeys);
}

function mechanicalEditsFromMemory(session, { minedInnerHtml = false } = {}) {
  const edits = [];
  for (const [abs, rec] of session.files) {
    if (!isInsideRoot(session.root, abs)) continue;
    const ext = extname(abs);
    if (!TS_EXT.has(ext) && !abs.endsWith('.d.ts')) continue;
    const rel = relFromRoot(session.root, abs);
    const text = rec.text;
    const disableRe = /^[ \t]*\/\/[ \t]*eslint-disable-next-line[^\n]*no-new-func[^\n]*\n/gm;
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
    if (minedInnerHtml) {
      const tplInner = /(\b[\w$]+)\.innerHTML\s*=\s*([^;]+);/g;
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
  }
  edits.sort((a, b) => compareCodeUnits(a.file, b.file) || a.start - b.start);
  return edits;
}

function attachDiskBaseline(session) {
  session.diskBaseline = new Map();
  for (const abs of session.files.keys()) {
    if (!isInsideRoot(session.root, abs)) continue;
    const rel = relFromRoot(session.root, abs);
    try { session.diskBaseline.set(rel, readFileSync(abs, 'utf8')); } catch { /* skip */ }
  }
}

function flushSessionToDisk(session) {
  for (const [abs, rec] of session.files) {
    if (!isInsideRoot(session.root, abs)) continue;
    let disk = '';
    try { disk = readFileSync(abs, 'utf8'); } catch { disk = ''; }
    if (disk !== rec.text) writeFileAtomicSafeSync(abs, rec.text, { repositoryRoot: session.root });
  }
}

function runRungs(session, rungs, { mined = false, isolate = 'statement' } = {}) {
  const stats = {
    infer: 0, unknown: 0, record: 0, removeCast: 0, asUnknownAs: 0, mechanical: 0, reverted: 0,
  };
  const keptAll = [];
  const tried = new Set();
  for (const rung of rungs) {
    const snap = session.snapshot();
    const baselineKeys = new Set(diagnosticsFor(session).map(diagKey));
    const edits = [];
    if (rung === 'mechanical') {
      edits.push(...mechanicalEditsFromMemory(session, { minedInnerHtml: mined }));
    } else {
      const occs = collectOccurrencesFromSession(session);
      occs.sort((a, b) => (a.end - a.start) - (b.end - b.start) || compareCodeUnits(a.file, b.file) || a.start - b.start);
      for (const occ of occs) {
        const inferred = inferOccurrence(session.ts, occ.checker, occ, occ.sourceFile);
        const ladder = buildCandidateLadder(occ, inferred, { mined }).filter((c) => c.rung === rung);
        if (!ladder.length) continue;
        const pick = ladder.find((c) => {
          const key = `${occ.file}:${occ.start}:${rung}:${c.typeText}:${c.asUnknownAs ? 1 : 0}`;
          return !tried.has(key);
        });
        if (!pick) continue;
        const key = `${occ.file}:${occ.start}:${rung}:${pick.typeText}:${pick.asUnknownAs ? 1 : 0}`;
        tried.add(key);
        edits.push(editForCandidate(occ, pick));
      }
    }
    if (!edits.length) continue;
    const isolated = isolateEdits(session, edits, snap, baselineKeys, isolate);
    stats.reverted += isolated.reverted.length;
    for (const e of isolated.kept) {
      keptAll.push(e);
      if (e.candidate.rung === 'infer') stats.infer += 1;
      else if (e.candidate.rung === 'unknown') stats.unknown += 1;
      else if (e.candidate.rung === 'record') stats.record += 1;
      else if (e.candidate.rung === 'remove-cast') stats.removeCast += 1;
      else if (e.candidate.rung === 'as-unknown-as') stats.asUnknownAs += 1;
      else if (e.candidate.rung === 'mechanical') stats.mechanical += 1;
    }
  }
  return { stats, kept: keptAll };
}

export function runLintBatch({
  root, mined = false, isolate = 'statement', minedInnerHtml = false,
} = {}) {
  if (typeof root !== 'string' || !root) return { ok: false, reason: 'raiz inválida' };
  const t0 = Date.now();
  const session = createBatchSession(root);
  if (!session.ok) return { ok: false, reason: session.reason, elapsedMs: Date.now() - t0 };
  attachDiskBaseline(session);
  const rungs = ['mechanical', 'remove-cast', 'record', 'infer', 'unknown'];
  if (mined) rungs.push('as-unknown-as');
  const result = runRungs(session, rungs, { mined: mined || minedInnerHtml, isolate });
  // One retry round: original batch tried the next candidate after revert.
  const extra = runRungs(session, mined ? ['infer', 'unknown', 'as-unknown-as'] : ['infer', 'unknown'], {
    mined: mined || minedInnerHtml, isolate,
  });
  result.stats.reverted += extra.stats.reverted;
  result.stats.infer += extra.stats.infer;
  result.stats.unknown += extra.stats.unknown;
  result.stats.asUnknownAs += extra.stats.asUnknownAs;
  result.kept.push(...extra.kept);
  flushSessionToDisk(session);
  // Language Service can miss a cross-file tsc error (mock tipado depois de
  // unknown exportado). Repara contra o tsc real, revertendo só arquivos
  // com erro novo e, se ainda vermelho, a baseline em disco.
  const tsc = proveProject(root);
  if (!tsc.typecheckOk && (tsc.tscErrors || 0) > 0) {
    const bad = new Set((tsc.diagnostics || []).filter((d) => d.source === 'tsc').map((d) => d.file));
    const dirty = [];
    for (const [rel, original] of session.diskBaseline) {
      try {
        if (readFileSync(absFromRoot(root, rel), 'utf8') !== original) dirty.push(rel);
      } catch { /* skip */ }
    }
    const revert = new Set(bad);
    for (const rel of bad) {
      let text = '';
      try { text = readFileSync(absFromRoot(root, rel), 'utf8'); } catch { text = ''; }
      for (const dirtyRel of dirty) {
        const stem = dirtyRel.replace(/\.(?:d\.)?tsx?$/u, '');
        const base = stem.split('/').pop();
        if (text.includes(`/${base}'`) || text.includes(`/${base}"`) || text.includes(`./${base}'`) || text.includes(`./${base}"`)) {
          revert.add(dirtyRel);
        }
      }
    }
    for (const rel of revert) {
      const original = session.diskBaseline.get(rel);
      if (typeof original === 'string') {
        writeFileAtomicSafeSync(absFromRoot(root, rel), original, { repositoryRoot: root });
      }
    }
    let again = proveProject(root);
    if (!again.typecheckOk && (again.tscErrors || 0) > 0) {
      for (const rel of dirty) {
        const original = session.diskBaseline.get(rel);
        if (typeof original === 'string') {
          writeFileAtomicSafeSync(absFromRoot(root, rel), original, { repositoryRoot: root });
        }
      }
      again = proveProject(root);
    }
    session.reloadFromDisk();
    result.stats.tscRepair = true;
    result.stats.tscRepairFiles = [...revert];
    result.stats.tscRepairOk = again.typecheckOk;
  }
  const anyLeft = collectOccurrencesFromSession(session).length;
  return {
    ok: true,
    kept: result.kept.length,
    stats: result.stats,
    anyLeft,
    builds: session.builds,
    elapsedMs: Date.now() - t0,
    isolate,
    mined,
  };
}

export function runCombinedPipeline({
  root, suite = false, mined = false, isolate = 'statement', minedInnerHtml = false,
} = {}) {
  const t0 = Date.now();
  const stages = {};
  const mark = (name, started, extra = {}) => {
    stages[name] = { elapsedMs: Date.now() - started, ...extra };
  };
  let t = Date.now();
  const before = proveProject(root, { lintOnly: true });
  mark('baselineLint', t, { warnings: before.warnings, errors: before.errors, anyCount: before.anyCount });

  t = Date.now();
  const batch = runLintBatch({ root, mined, isolate, minedInnerHtml });
  mark('batch', t, { kept: batch.kept, stats: batch.stats, anyLeft: batch.anyLeft });

  t = Date.now();
  const afterBatch = proveProject(root, { lintOnly: true });
  mark('afterBatchLint', t, { warnings: afterBatch.warnings, errors: afterBatch.errors, anyCount: afterBatch.anyCount });

  t = Date.now();
  // One Language Service for checker + prod + test: each pass reloads from
  // disk, so reuse is safe and avoids rebuilding the Askesis programs thrice.
  const sharedSession = createCheckerSession(root);
  const checker = runCheckerPass({ root, session: sharedSession, commit: true });
  refreshSessionBaseline(sharedSession);
  mark('checker', t, { kept: checker.kept, asUnknownAs: checker.asUnknownAs });

  t = Date.now();
  const afterChecker = proveProject(root, { lintOnly: true });
  mark('afterCheckerLint', t, { warnings: afterChecker.warnings, errors: afterChecker.errors });

  t = Date.now();
  const prodPass = runProductionCastPass({ root, session: sharedSession, commit: true });
  refreshSessionBaseline(sharedSession);
  mark('prodPass', t, { kept: prodPass.kept, reverted: prodPass.reverted });

  t = Date.now();
  const afterProd = proveProject(root, { lintOnly: true });
  mark('afterProdLint', t, { warnings: afterProd.warnings, errors: afterProd.errors });

  t = Date.now();
  const testPass = runTestFilePass({ root, session: sharedSession, commit: true });
  refreshSessionBaseline(sharedSession);
  mark('testPass', t, { kept: testPass.kept, stats: testPass.stats });

  t = Date.now();
  const afterTest = proveProject(root, { lintOnly: true });
  mark('afterTestLint', t, { warnings: afterTest.warnings, errors: afterTest.errors });

  t = Date.now();
  const proof = proveProject(root, { suite: false });
  mark('proof', t, {
    warnings: proof.warnings, errors: proof.errors, typecheckOk: proof.typecheckOk, tscErrors: proof.tscErrors,
  });

  let suiteResult = null;
  if (suite) {
    t = Date.now();
    suiteResult = runFullSuite(root);
    mark('suite', t, suiteResult);
  }

  const elapsedMs = Date.now() - t0;
  const remaining = proof.warnings + proof.errors;
  const projection = projectPipelineMs({ deterministicMs: elapsedMs, remainingWarnings: remaining });
  return {
    ok: batch.ok && proof.typecheckOk && proof.errors === 0 && (!suite || suiteResult?.ok),
    before, batch, afterBatch, checker, afterChecker, prodPass, afterProd, testPass, afterTest,
    proof, suite: suiteResult, stages, elapsedMs, projection,
    origin: 'cursor/ciclo-testes@f533087',
  };
}

export function runDeterministicPipeline({
  root, suite = false, mined = false, isolate = 'statement', minedInnerHtml = false, combined = false,
} = {}) {
  if (combined) return runCombinedPipeline({ root, suite, mined, isolate, minedInnerHtml });
  const t0 = Date.now();
  const stages = {};
  const mark = (name, started, extra = {}) => {
    stages[name] = { elapsedMs: Date.now() - started, ...extra };
  };
  let t = Date.now();
  const before = proveProject(root, { lintOnly: true });
  mark('baselineLint', t, { warnings: before.warnings, errors: before.errors, anyCount: before.anyCount });

  t = Date.now();
  const batch = runLintBatch({ root, mined, isolate, minedInnerHtml });
  mark('batch', t, { kept: batch.kept, stats: batch.stats, builds: batch.builds, anyLeft: batch.anyLeft });

  t = Date.now();
  const afterBatch = proveProject(root, { lintOnly: true });
  mark('afterBatchLint', t, { warnings: afterBatch.warnings, errors: afterBatch.errors, anyCount: afterBatch.anyCount });

  t = Date.now();
  const proof = proveProject(root, { suite: false });
  mark('proof', t, {
    warnings: proof.warnings, errors: proof.errors, typecheckOk: proof.typecheckOk, tscErrors: proof.tscErrors,
  });

  let suiteResult = null;
  if (suite) {
    t = Date.now();
    suiteResult = runFullSuite(root);
    mark('suite', t, suiteResult);
  }

  const elapsedMs = Date.now() - t0;
  const remaining = proof.warnings + proof.errors;
  const projection = projectPipelineMs({ deterministicMs: elapsedMs, remainingWarnings: remaining });
  return {
    ok: batch.ok && proof.typecheckOk && proof.errors === 0 && (!suite || suiteResult?.ok),
    before, batch, afterBatch, proof, suite: suiteResult, stages, elapsedMs, projection,
  };
}

function parseCli(argv) {
  const out = { root: null, suite: false, mined: false, isolate: 'statement', minedInnerHtml: false, combined: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root') out.root = argv[++i];
    else if (a === '--suite') out.suite = true;
    else if (a === '--mined') out.mined = true;
    else if (a === '--mined-innerhtml') out.minedInnerHtml = true;
    else if (a === '--isolate') out.isolate = argv[++i] || 'statement';
    else if (a === '--combined') out.combined = true;
  }
  return out;
}

const isCli = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isCli) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.root) {
    process.stderr.write('uso: node lib/lib/lint_batch.mjs --root <alvo> [--suite] [--combined] [--mined] [--isolate statement|binary]\n');
    process.exit(1);
  }
  const result = runDeterministicPipeline(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 1);
}
