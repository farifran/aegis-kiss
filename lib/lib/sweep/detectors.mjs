// Pluggable sweep detectors. Each detector receives the project root and
// returns points {file, line, column, type, message, context}.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { compareCodeUnits } from '../canonical_json.mjs';
import { buildSanitizedEnv } from '../subprocess_env.mjs';
import { loadTypeScript } from '../typescript_loader.mjs';

const STEP_TIMEOUT_MS = 120_000;
const SUITE_TIMEOUT_MS = 600_000;
const SOURCE_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx']);
const SKIP_DIR = new Set(['node_modules', 'dist', 'coverage', '.git', '.vite', '.harness']);

function relFromRoot(root, abs) {
  return relative(root, abs).split(sep).join('/');
}

function snippet(root, rel, line) {
  try {
    const lines = readFileSync(resolve(root, rel), 'utf8').split('\n');
    const idx = Math.max(0, (line || 1) - 1);
    return lines.slice(Math.max(0, idx - 1), idx + 2).join('\n');
  } catch {
    return '';
  }
}

function sortPoints(points) {
  return [...points].sort((a, b) => (
    compareCodeUnits(a.file, b.file) || (a.line - b.line) || (a.column - b.column) || compareCodeUnits(a.type, b.type)
  ));
}

function localBin(root, name) {
  const bin = resolve(root, 'node_modules/.bin', name);
  return existsSync(bin) ? bin : null;
}

function runArgv(root, argv, timeoutMs) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { status: 1, stdout: '', stderr: 'empty_argv', elapsedMs: 0 };
  }
  const t0 = Date.now();
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: buildSanitizedEnv(),
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    elapsedMs: Date.now() - t0,
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

export function listSourceFiles(root, exts = SOURCE_EXT) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
      if (SKIP_DIR.has(entry.name)) continue;
      const abs = resolve(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { walk(abs); continue; }
      if (!entry.isFile()) continue;
      if (exts.has(extname(entry.name))) out.push(relFromRoot(root, abs));
    }
  };
  walk(root);
  return out;
}

function detectEslint(root, options = {}) {
  const bin = localBin(root, 'eslint');
  if (!bin) return { ok: false, reason: 'eslint_ausente', points: [], elapsedMs: 0 };
  const files = Array.isArray(options.files) && options.files.length ? options.files : ['.'];
  const run = runArgv(root, [bin, '--format', 'json', ...files], STEP_TIMEOUT_MS);
  const rules = Array.isArray(options.rules) ? new Set(options.rules) : null;
  const includeWarnings = options.includeWarnings !== false;
  const points = [];
  try {
    const report = JSON.parse(run.stdout || '[]');
    for (const file of report) {
      const rel = relFromRoot(root, file.filePath);
      for (const msg of file.messages || []) {
        if (msg.severity === 1 && !includeWarnings) continue;
        if (rules && msg.ruleId && !rules.has(msg.ruleId)) continue;
        if (rules && !msg.ruleId) continue;
        points.push({
          file: rel,
          line: msg.line || 1,
          column: msg.column || 1,
          type: msg.ruleId || (msg.severity === 2 ? 'eslint-error' : 'eslint-warning'),
          message: msg.message || '',
          context: snippet(root, rel, msg.line || 1),
        });
      }
    }
  } catch {
    return { ok: false, reason: 'eslint_json_invalido', points: [], elapsedMs: run.elapsedMs };
  }
  return { ok: true, points: sortPoints(points), elapsedMs: run.elapsedMs, rawStatus: run.status };
}

function parseTscErrors(root, output) {
  const points = [];
  const re = /^(.+)\((\d+),(\d+)\): error (TS\d+): (.*)$/gm;
  let m;
  while ((m = re.exec(output))) {
    const abs = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
    const rel = relFromRoot(root, abs);
    points.push({
      file: rel,
      line: Number(m[2]),
      column: Number(m[3]),
      type: m[4],
      message: m[5],
      context: snippet(root, rel, Number(m[2])),
    });
  }
  return points;
}

function detectTsc(root, options = {}) {
  const bin = localBin(root, 'tsc');
  if (!bin) return { ok: false, reason: 'tsc_ausente', points: [], elapsedMs: 0 };
  const projects = Array.isArray(options.projects) && options.projects.length
    ? options.projects
    : ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json'].filter((n) => existsSync(resolve(root, n)));
  const extra = Array.isArray(options.extraFlags) ? options.extraFlags.filter((f) => typeof f === 'string') : [];
  const t0 = Date.now();
  const seen = new Set();
  const points = [];
  for (const project of projects) {
    const run = runArgv(root, [bin, '-p', project, '--noEmit', '--pretty', 'false', ...extra], STEP_TIMEOUT_MS);
    const out = `${run.stdout}\n${run.stderr}`;
    for (const point of parseTscErrors(root, out)) {
      const key = `${point.file}:${point.line}:${point.column}:${point.type}:${point.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      points.push(point);
    }
  }
  return { ok: true, points: sortPoints(points), elapsedMs: Date.now() - t0 };
}

function detectGrep(root, options = {}) {
  const pattern = typeof options.pattern === 'string' ? options.pattern : '';
  if (!pattern || pattern.length > 200) {
    return { ok: false, reason: 'grep_pattern_invalido', points: [], elapsedMs: 0 };
  }
  let re;
  try { re = new RegExp(pattern, options.flags || 'g'); } catch {
    return { ok: false, reason: 'grep_regex_invalida', points: [], elapsedMs: 0 };
  }
  const t0 = Date.now();
  const files = Array.isArray(options.files) && options.files.length ? options.files : listSourceFiles(root);
  const points = [];
  for (const rel of files) {
    let text = '';
    try { text = readFileSync(resolve(root, rel), 'utf8'); } catch { continue; }
    if (text.length > 1_000_000) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(lines[i]))) {
        points.push({
          file: rel,
          line: i + 1,
          column: (m.index || 0) + 1,
          type: options.type || 'grep',
          message: options.message || `match ${pattern}`,
          context: snippet(root, rel, i + 1),
        });
        if (!re.global) break;
      }
    }
  }
  return { ok: true, points: sortPoints(points), elapsedMs: Date.now() - t0 };
}

function detectAst(root, options = {}) {
  const ts = loadTypeScript();
  if (!ts) return { ok: false, reason: 'typescript_unavailable', points: [], elapsedMs: 0 };
  const query = options.query || 'as-any';
  const t0 = Date.now();
  const files = Array.isArray(options.files) && options.files.length ? options.files : listSourceFiles(root);
  const points = [];
  for (const rel of files) {
    let text = '';
    try { text = readFileSync(resolve(root, rel), 'utf8'); } catch { continue; }
    const kind = rel.endsWith('.tsx') || rel.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (node) => {
      let hit = false;
      if (query === 'as-any' && ts.isAsExpression(node) && node.type?.kind === ts.SyntaxKind.AnyKeyword) hit = true;
      if (query === 'call' && ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text
          : (ts.isPropertyAccessExpression(callee) ? callee.name.text : '');
        if (name && name === options.name) hit = true;
      }
      if (hit) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        points.push({
          file: rel,
          line: pos.line + 1,
          column: pos.character + 1,
          type: `ast:${query}`,
          message: options.message || `AST ${query}`,
          context: snippet(root, rel, pos.line + 1),
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { ok: true, points: sortPoints(points), elapsedMs: Date.now() - t0 };
}

function detectTestFailures(root, options = {}) {
  const vitest = localBin(root, 'vitest');
  const argv = Array.isArray(options.argv) && options.argv.length
    ? options.argv
    : (vitest ? [vitest, 'run', '--reporter=json'] : null);
  if (!argv) return { ok: false, reason: 'vitest_ausente', points: [], elapsedMs: 0 };
  const run = runArgv(root, argv, SUITE_TIMEOUT_MS);
  const points = [];
  try {
    const report = JSON.parse(run.stdout || '{}');
    const files = report.testResults || report.results || [];
    for (const file of files) {
      const rel = file.name ? relFromRoot(root, file.name) : (file.file || '');
      for (const assertion of file.assertionResults || []) {
        if (assertion.status !== 'failed') continue;
        points.push({
          file: rel,
          line: 1,
          column: 1,
          type: 'test-failure',
          message: assertion.fullName || assertion.title || 'failed test',
          context: (assertion.failureMessages || []).join('\n').slice(0, 400),
        });
      }
    }
  } catch {
    const lines = `${run.stdout}\n${run.stderr}`.split('\n');
    for (const line of lines) {
      const m = line.match(/FAIL\s+(\S+)/);
      if (!m) continue;
      points.push({
        file: m[1],
        line: 1,
        column: 1,
        type: 'test-failure',
        message: line.trim().slice(0, 200),
        context: '',
      });
    }
  }
  return { ok: run.status === 0 || points.length > 0, points: sortPoints(points), elapsedMs: run.elapsedMs };
}

const DETECTORS = new Map([
  ['eslint', detectEslint],
  ['tsc', detectTsc],
  ['grep', detectGrep],
  ['ast', detectAst],
  ['test-failures', detectTestFailures],
]);

export function listDetectorKinds() {
  return [...DETECTORS.keys()];
}

export function runDetector(root, detector, injected = null) {
  if (typeof injected === 'function') return injected(root, detector);
  const kind = detector?.kind;
  const impl = DETECTORS.get(kind);
  if (!impl) return { ok: false, reason: `detector_desconhecido:${kind}`, points: [], elapsedMs: 0 };
  return impl(root, detector.options || {});
}

export function filterPointsByFiles(points, files) {
  if (!Array.isArray(files) || files.length === 0) return points || [];
  const set = new Set(files);
  return (points || []).filter((p) => set.has(p.file));
}

export function runProofCommands(root, commands = []) {
  const results = [];
  const t0 = Date.now();
  for (const cmd of commands) {
    const started = Date.now();
    if (cmd?.kind === 'vitest' || cmd?.id === 'suite') {
      const vitest = localBin(root, 'vitest');
      if (!vitest) {
        results.push({ id: cmd.id || 'suite', ok: false, reason: 'vitest_ausente', elapsedMs: Date.now() - started });
        continue;
      }
      const run = runArgv(root, [vitest, 'run'], SUITE_TIMEOUT_MS);
      const out = `${run.stdout}\n${run.stderr}`;
      const pass = out.match(/Tests\s+(\d+)\s+passed/);
      const fail = out.match(/(\d+)\s+failed/);
      results.push({
        id: cmd.id || 'suite',
        ok: run.status === 0,
        passed: pass ? Number(pass[1]) : 0,
        failed: fail ? Number(fail[1]) : (run.status === 0 ? 0 : 1),
        elapsedMs: Date.now() - started,
      });
      continue;
    }
    const argv = Array.isArray(cmd?.argv) ? cmd.argv : null;
    if (!argv) {
      results.push({ id: cmd?.id || 'cmd', ok: false, reason: 'argv_ausente', elapsedMs: Date.now() - started });
      continue;
    }
    const resolved = argv.map((part, i) => {
      if (i === 0 && (part === 'eslint' || part === 'tsc' || part === 'vitest')) {
        return localBin(root, part) || part;
      }
      if (i === 0 && part === 'npx' && argv[1]) {
        return localBin(root, argv[1]) || part;
      }
      return part;
    });
    const finalArgv = resolved[0] !== argv[0] && argv[0] === 'npx' ? resolved.slice(1) : resolved;
    const run = runArgv(root, finalArgv, cmd.timeoutMs || STEP_TIMEOUT_MS);
    const okExit = Array.isArray(cmd.okExit) ? cmd.okExit : [0];
    results.push({
      id: cmd.id || argv.join(' '),
      ok: okExit.includes(run.status),
      status: run.status,
      elapsedMs: Date.now() - started,
    });
  }
  return { ok: results.every((r) => r.ok), results, elapsedMs: Date.now() - t0 };
}

export function createTsProofSession(root) {
  const ts = loadTypeScript();
  if (!ts) return { ok: false, reason: 'typescript_unavailable', programs: [] };
  const names = ['tsconfig.app.json', 'tsconfig.test.json', 'tsconfig.json']
    .map((n) => resolve(root, n)).filter((p) => existsSync(p));
  const programs = [];
  for (const configPath of names) {
    const raw = ts.readConfigFile(configPath, ts.sys.readFile);
    if (raw.error) continue;
    const parsed = ts.parseJsonConfigFileContent(raw.config ?? {}, ts.sys, root, undefined, configPath);
    if (!parsed.fileNames.length) continue;
    const options = { ...parsed.options, noEmit: true };
    programs.push({ configPath, options, fileNames: parsed.fileNames });
  }
  return {
    ok: programs.length > 0,
    ts,
    root,
    programs,
    rebuild() {
      this.built = this.programs.map((p) => {
        const program = ts.createProgram({ rootNames: p.fileNames, options: p.options });
        return { ...p, program };
      });
      return this.built;
    },
    errorsForFiles(files) {
      if (!this.built) this.rebuild();
      const want = new Set(files || []);
      const hits = [];
      for (const entry of this.built) {
        const diags = [
          ...entry.program.getSyntacticDiagnostics(),
          ...entry.program.getSemanticDiagnostics(),
        ];
        for (const d of diags) {
          if (!d.file) continue;
          const rel = relFromRoot(root, d.file.fileName);
          if (want.size && !want.has(rel)) continue;
          const pos = d.file.getLineAndCharacterOfPosition(d.start || 0);
          hits.push({
            file: rel,
            line: pos.line + 1,
            column: pos.character + 1,
            type: `TS${d.code}`,
            message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
          });
        }
      }
      return hits;
    },
  };
}

export { parseTscErrors, runArgv };
