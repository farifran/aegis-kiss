import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, delimiter, resolve } from 'node:path';
import process from 'node:process';
import { loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { detectAstLanguages, executableCodeExtensionPattern, probeAstAdapters } from './ast_adapters.mjs';
import { compareCodeUnits, isPlainObject as isPlainConfigObject } from './canonical_json.mjs';
import { isDependencyFreezeRule } from './dependency_guard.mjs';
import { stopHookTimeoutSeconds } from './hook_runtime.mjs';
import { readSafeJson, readSafeUtf8Text, resolveSafePathInRoot, writeFileAtomicSafe } from './safe_fs.mjs';
import { execFileSyncResolved } from './spawn_command.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';
import {
  discoverWorkspace,
  hasRootLayoutCode,
  isProductTestPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  sourceRootsLabel,
} from './workspace_observer.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  AGENTS_APPROVED_MARKER, AGENTS_DRAFT_MARKER, ARCHITECTURE_DRAFT_MARKER,
  hostAmbiguityQuestion, LOCAL_HOST_REL, MACHINE_LOCAL_GITIGNORE_LINES,
} from './commit_layers.mjs';
import { probeHostCapabilities } from './host_capabilities.mjs';

const knownFrameworks = ['react', 'next', 'vue', 'nuxt', 'svelte', '@angular/core', 'solid-js', 'express', 'fastify', 'hono', '@nestjs/core'];
const knownPythonFrameworks = ['fastapi', 'django', 'flask', 'starlette', 'litestar', 'pydantic', 'sqlalchemy', 'typer', 'click', 'celery', 'tornado', 'aiohttp'];
const pythonManifestFiles = ['pyproject.toml', 'pytest.ini', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'uv.lock', 'poetry.lock'];
const forbiddenInitRoots = new Set(['.', '..', '.git', '.github', '.harness', 'scripts', 'node_modules', '.venv', 'venv', '__pycache__', 'target']);
const jsTsExtRe = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;


// --- Toolchain ancorada no manifesto (B18) ---
/** @type {[string, string][]} */
const lockfilePackageManagers = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];
const eslintConfigCandidates = [
  'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
  'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts',
  '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yml', '.eslintrc.yaml',
];
const vitestConfigCandidates = [
  'vitest.config.ts', 'vitest.config.js', 'vitest.config.mjs',
  'vitest.config.cjs', 'vitest.config.mts', 'vitest.config.cts',
];
const jestConfigCandidates = [
  'jest.config.js', 'jest.config.ts', 'jest.config.mjs',
  'jest.config.cjs', 'jest.config.json',
];

function readPackageManifest(projectDir, repositoryRoot) {
  const res = readSafeJson(resolve(projectDir, 'package.json'), { repositoryRoot });
  if (res.status === 'MISSING') return { pkg: null, status: 'missing' };
  if (res.status !== 'OK' || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
    return { pkg: null, status: 'invalid' };
  }
  return { pkg: res.value, status: 'ok' };
}

function packageManagerWarnings({ declared, lockfiles, name }) {
  const warnings = [];
  const lockfile = lockfiles[0] ?? null;
  if (declared && lockfile && declared !== lockfile.name) {
    warnings.push(`packageManager declara ${declared}, mas o lockfile é ${lockfile.file} (${lockfile.name}): comandos gerados usam ${declared}; alinhe manifesto e lockfile.`);
  }
  if (lockfiles.length > 1) {
    warnings.push(`Múltiplos lockfiles (${lockfiles.map((l) => l.file).join(', ')}): gerenciador ambíguo, usando ${name}.`);
  }
  return warnings;
}

function declaredPackageManager(pkg) {
  if (typeof pkg?.packageManager !== 'string') return null;
  return pkg.packageManager.trim().match(/^(npm|pnpm|yarn|bun)@/u)?.[1] ?? null;
}

function detectPackageManager(projectDir, pkg) {
  const lockfiles = lockfilePackageManagers
    .filter(([file]) => existsSync(resolve(projectDir, file)))
    .map(([file, name]) => ({ file, name }));
  const declared = declaredPackageManager(pkg);
  const lockfile = lockfiles[0] ?? null;
  const name = declared ?? lockfile?.name ?? 'npm';
  let source = 'default';
  if (declared) source = 'packageManager';
  else if (lockfile) source = 'lockfile';
  return {
    name,
    source,
    lockfile: lockfile?.file ?? null,
    declared,
    warnings: packageManagerWarnings({ declared, lockfiles, name }),
  };
}

function execBinCommand(packageManager, bin, args) {
  if (packageManager === 'pnpm') return ['pnpm', 'exec', bin, ...args];
  if (packageManager === 'yarn') return ['yarn', bin, ...args];
  if (packageManager === 'bun') return ['bunx', bin, ...args];
  return ['npx', bin, ...args];
}

function runScriptCommand(packageManager, script) {
  return packageManager === 'yarn' ? ['yarn', script] : [packageManager, 'run', script];
}

function firstExistingFile(projectDir, candidates) {
  return candidates.find((name) => existsSync(resolve(projectDir, name))) ?? null;
}

function scriptMentions(pkg, script, needle, seen = new Set()) {
  if (seen.has(script)) return false;
  seen.add(script);
  const value = pkg?.scripts?.[script];
  if (typeof value !== 'string') return false;
  if (new RegExp(`\\b${needle}\\b`, 'u').test(value)) return true;
  // Script indireto: lint -> "npm run lint:js" -> "eslint ."
  for (const m of value.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/gu)) {
    if (scriptMentions(pkg, m[1], needle, seen)) return true;
  }
  return false;
}

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isCommandPresent(command, projectDir, repositoryRoot, pathEnv) {
  const bin = Array.isArray(command) ? command[0] : null;
  if (typeof bin !== 'string' || !bin) return false;
  if (bin.includes('/')) {
    return isExecutableFile(resolve(projectDir, bin)) || isExecutableFile(resolve(repositoryRoot, bin));
  }
  const localBins = [projectDir, repositoryRoot]
    .map((dir) => resolve(dir, 'node_modules/.bin', bin));
  if (localBins.some(isExecutableFile)) return true;
  return String(pathEnv ?? '').split(delimiter).filter(Boolean)
    .some((dir) => isExecutableFile(resolve(dir, bin)));
}

function readJsonSafe(filePath, rootDir) {
  const res = readSafeJson(filePath, { repositoryRoot: rootDir });
  return res.status === 'OK' ? res.value : null;
}

function readTextSafe(filePath, rootDir) {
  const res = readSafeUtf8Text(filePath, { repositoryRoot: rootDir });
  return res.status === 'OK' && res.text !== null ? res.text : '';
}

function extractPyprojectName(tomlText) {
  let section = '';
  for (const rawLine of tomlText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/u);
    if (secMatch) { section = secMatch[1].trim(); continue; }
    if (section === 'project' || section === 'tool.poetry') {
      const nameMatch = line.match(/^name\s*=\s*["']([^"']+)["']/u);
      if (nameMatch) return nameMatch[1].trim();
    }
  }
  return null;
}

function normalizePythonDepName(raw) {
  return String(raw ?? '').trim().toLowerCase().replaceAll('_', '-')
    .split(/[<>=!~;[\s]/u)[0]?.replace(/\.+$/u, '') ?? '';
}

function collectRequirementNames(reqs, names) {
  for (const line of reqs.split('\n')) {
    const clean = line.split('#')[0].trim();
    if (!clean || clean.startsWith('-')) continue;
    const name = normalizePythonDepName(clean);
    if (name) names.add(name);
  }
}

function isPythonDepsSection(section) {
  return section === 'project' || section === 'dependency-groups'
    || section.startsWith('project.optional-dependencies')
    || section === 'tool.poetry.dependencies'
    || section.startsWith('tool.poetry.group.');
}

function collectPyprojectDepNames(toml, names) {
  let section = '';
  for (const rawLine of toml.split('\n')) {
    const line = rawLine.trim();
    const secMatch = line.match(/^\[([^\]]+)\]$/u);
    if (secMatch) { section = secMatch[1].trim(); continue; }
    if (!isPythonDepsSection(section)) continue;
    for (const quoted of line.matchAll(/["']([A-Za-z0-9_.-]+(?:\[[^\]]*\])?[^"']*)["']/gu)) {
      const name = normalizePythonDepName(quoted[1]);
      if (name && name !== 'python') names.add(name);
    }
    const poetryKey = section.startsWith('tool.poetry') ? line.match(/^([A-Za-z0-9_.-]+)\s*=/u) : null;
    if (poetryKey) names.add(normalizePythonDepName(poetryKey[1]));
  }
}

function collectPythonDepNames(toml, reqs) {
  const names = new Set();
  collectRequirementNames(reqs, names);
  collectPyprojectDepNames(toml, names);
  return names;
}

function readPyprojectMetadata(projectDir, repositoryRoot = projectDir) {
  const toml = readTextSafe(resolve(projectDir, 'pyproject.toml'), repositoryRoot);
  const reqs = readTextSafe(resolve(projectDir, 'requirements.txt'), repositoryRoot);
  const depNames = collectPythonDepNames(toml, reqs);
  const hasTool = (tool, files) => depNames.has(tool)
    || new RegExp(`^\\[tool\\.${tool}\\b`, 'mu').test(toml)
    || files.some((f) => existsSync(resolve(projectDir, f)));
  return {
    name: extractPyprojectName(toml),
    frameworks: knownPythonFrameworks.filter((fw) => depNames.has(fw)),
    hasRuff: hasTool('ruff', ['ruff.toml', '.ruff.toml']),
    hasMypy: hasTool('mypy', ['mypy.ini', '.mypy.ini']),
    hasPyright: hasTool('pyright', ['pyrightconfig.json']),
    hasPytest: hasTool('pytest', ['pytest.ini']),
  };
}

function detectEcosystems(projectDir) {
  const ecosystems = [];
  if (existsSync(resolve(projectDir, 'package.json'))) ecosystems.push('node');
  if (pythonManifestFiles.some((f) => existsSync(resolve(projectDir, f)))) ecosystems.push('python');
  return ecosystems.sort();
}

function isGitWorkTree(dir, timeoutMs = defaultGitTimeoutMs) {
  try {
    return execFileSyncResolved('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: buildSanitizedGitEnv(),
    }).trim() === 'true';
  } catch {
    return false;
  }
}

function detectTestRunnerFromDeps(pkg) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (deps.vitest) return 'vitest';
  if (deps.jest) return 'jest';
  return 'node_test';
}

function detectConfiguredTestRunner(cmd, hasReportFile) {
  const joined = cmd.join(' ').toLowerCase();
  if (joined.includes('vitest')) return 'vitest';
  if (joined.includes('jest')) return 'jest';
  if (joined.includes('pytest')) return 'pytest';
  return hasReportFile ? 'custom_with_report' : 'custom_without_report';
}

function detectTestRunner(cfg, pkg, ecosystems = []) {
  if (cfg.testCommand === null) return 'disabled';
  if (Array.isArray(cfg.testCommand)) {
    return detectConfiguredTestRunner(cfg.testCommand, Boolean(cfg.testReportFile));
  }
  if (ecosystems.length > 0 && !ecosystems.includes('node')) return 'unconfigured';
  return detectTestRunnerFromDeps(pkg);
}

function resolveLintTag(lintMode) {
  if (lintMode === 'delegated+diff') return 'eslint_diff';
  if (lintMode === 'delegated') return 'lint';
  if (lintMode === 'universal') return 'eslint';
  return null;
}

function resolveLintMode(lintCommand, ecosystems = []) {
  if (lintCommand === null) return 'disabled';
  const nonNodeOnly = ecosystems.length > 0 && !ecosystems.includes('node');
  if (Array.isArray(lintCommand)) return nonNodeOnly ? 'delegated' : 'delegated+diff';
  return nonNodeOnly ? 'disabled' : 'universal';
}

function collectStrictTypeMechanisms(ctx, lintTag) {
  const out = [];
  if (ctx.typecheckReady) out.push('typecheck');
  if (lintTag) out.push(lintTag);
  out.push('diff_guard');
  return out;
}

function collectHtmlMechanisms(ctx) {
  const htmlChecks = ctx.extraChecks.filter((n) => /html|xss|sec/iu.test(n));
  if (htmlChecks.length) return htmlChecks.map((n) => `extraChecks:${n}`);
  return ctx.lintMode === 'delegated+diff' ? ['eslint'] : [];
}

function classifyHardRuleStatus(unique, text) {
  if (unique.length === 0) return 'uncovered';
  const onlyPassive = unique.every((m) => m === 'verify-contract[forbid]' || m === 'static_checks:secrets');
  if (onlyPassive && (/local-first|pii|telemetr|e2e/iu.test(text) || unique.length === 1)) {
    return 'partial';
  }
  return 'covered';
}

function initialRuleMechanisms(rule) {
  const out = [];
  if (rule.forbid?.length) out.push('verify-contract[forbid]');
  if (rule.forbidImports?.length) out.push('static_checks:forbid-import');
  return out;
}

function evaluateHardRuleCoverage(rule, ctx) {
  const mechanisms = initialRuleMechanisms(rule);
  const text = `${rule.id} ${rule.statement}`;
  const lintTag = resolveLintTag(ctx.lintMode);

  if (/boundary|fronteira|src\//iu.test(text)) mechanisms.push('guard-path', 'check:scope');
  if (/deterministic[-_ ]?time|date\.now|new date|performance\.now|tempo\s+determin/iu.test(text) && lintTag) mechanisms.push(lintTag);
  if (/strict[-_ ]?types|\bany\b|tipagem|typecheck|catch\s+vazio/iu.test(text)) {
    mechanisms.push(...collectStrictTypeMechanisms(ctx, lintTag));
  }
  if (/html|xss|dompurify|innerhtml|insertadjacenthtml|createcontextualfragment/iu.test(text)) {
    mechanisms.push(...collectHtmlMechanisms(ctx));
  }
  if (/guardrail|locale|i18n|sw\.js|manifest|precache/iu.test(text)) {
    mechanisms.push(...ctx.extraChecks.filter((n) => /locale|i18n|sw|manifest|guardrail/iu.test(n)).map((n) => `extraChecks:${n}`));
  }
  if (/local-first|secret|chave|key|token|pii|telemetr|crypto/iu.test(text)) mechanisms.push('static_checks:secrets');
  if (isDependencyFreezeRule(rule)) mechanisms.push('check:dependency_guard');

  const unique = [...new Set(mechanisms)];
  // Cobertura inferida por palavras-chave/mecanismos prováveis: heurística,
  // não prova mecânica de que a regra é imposta.
  return { id: rule.id, status: classifyHardRuleStatus(unique, text), mechanisms: unique, basis: 'heuristic' };
}

function appendCommandMessages(commands, warnings, notes) {
  for (const [label, info] of Object.entries(commands ?? {})) {
    if (info.state === 'configured' && info.present === false) {
      warnings.push(`${label}Command configurado (${info.command.join(' ')}) não encontrado no PATH nem em node_modules/.bin.`);
    }
    if (info.state === 'disabled') notes.push(`${label}Command=null: etapa desabilitada explicitamente.`);
    if (info.state === 'unconfigured') notes.push(`${label}Command ausente (undefined) e sem default aplicável: etapa não configurada.`);
  }
}

function appendLintTestMessages({ lintMode, testRunner }, warnings, notes) {
  if (lintMode === 'disabled') warnings.push('lintCommand=null: lint e eslint_diff desabilitados.');
  if (lintMode === 'delegated+diff') notes.push('lintCommand customizado ativo: linter do projeto roda no todo e eslint_diff aplica regras universais nas linhas adicionadas.');
  if (lintMode === 'delegated') notes.push(`lintCommand customizado ativo: linter delegado do projeto será executado no ${aegisCommand} check.`);
  if (testRunner === 'custom_without_report') warnings.push(`testCommand customizado sem testReportFile: ${aegisCommand} check usará fallback AST para validar AC-*.`);
}

function collectEnvironmentMessages({ gitRepo, hasNode, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner, manifestStatus, commands, packageManager }) {
  const warnings = [];
  const notes = [];
  if (!gitRepo) warnings.push(`Repositório git ausente: ${aegisCommand} check sem --skip-diff falhará fechado.`);
  if (hasNode && !nodeModulesPresent) warnings.push(`node_modules ausente: instale as dependências antes de rodar ${aegisCommand} check.`);
  if (missingRoots.length) warnings.push(`Raiz(es) de produto ausente(s): ${missingRoots.join(', ')}`);
  if (!hasArch) warnings.push(`ARCHITECTURE.md ausente: rode ${aegisCommand} init ou crie ARCHITECTURE.md.`);
  appendLintTestMessages({ lintMode, testRunner }, warnings, notes);
  if (manifestStatus === 'invalid') {
    warnings.push('package.json inválido ou ilegível: detecção de stack/comandos degradada (manifesto não foi interpretado).');
  }
  for (const warning of packageManager?.warnings ?? []) warnings.push(warning);
  appendCommandMessages(commands, warnings, notes);
  return { warnings, notes };
}

function appendHardRuleMessages(hardRules, warnings, notes) {
  for (const hr of hardRules) {
    if (hr.status === 'uncovered') warnings.push(`Regra [hard] sem cobertura mecânica: ${hr.id} (adicione [forbid: ...] ou extraChecks).`);
    else if (hr.status === 'partial') notes.push(`Regra [hard] ${hr.id} tem cobertura parcial (revisão contratual/estática sem check runtime dedicado).`);
  }
}

function loadDiagnosticsHardRules(repositoryRoot, ctx) {
  const rules = loadArchitectureRulesOrNull(repositoryRoot);
  if (rules === null) {
    return {
      hardRules: [],
      archWarning: 'ARCHITECTURE.md inválido, symlink ou acima do limite seguro: regras [hard] não foram carregadas.',
    };
  }
  const hardRules = rules.filter((r) => r.level === 'hard').map((rule) => evaluateHardRuleCoverage(rule, ctx));
  return { hardRules, archWarning: null };
}

function describeCommandState({ configured, defaultCommand, presentProbe }) {
  if (configured === null) return { state: 'disabled', command: null, present: null };
  if (Array.isArray(configured)) {
    return { state: 'configured', command: [...configured], present: presentProbe(configured) };
  }
  if (defaultCommand) {
    return {
      state: 'default',
      command: defaultCommand,
      present: presentProbe(defaultCommand),
    };
  }
  return { state: 'unconfigured', command: null, present: null };
}

function buildDiagnosticsCommands({ cfg, ecosystems, hasTsconfig, pkg, projectDir, repositoryRoot, pathEnv }) {
  const presentProbe = (command) => isCommandPresent(command, projectDir, repositoryRoot, pathEnv);
  const hasNode = ecosystems.includes('node');
  const deps = readPackageDeps(pkg);
  let defaultTest = null;
  if (hasNode && deps.vitest) defaultTest = ['vitest'];
  else if (hasNode && deps.jest) defaultTest = ['jest'];
  else if (hasNode) defaultTest = ['node', '--test'];
  return {
    typecheck: describeCommandState({
      configured: cfg.typecheckCommand,
      defaultCommand: hasTsconfig ? ['tsc', '--noEmit'] : null,
      presentProbe,
    }),
    lint: describeCommandState({
      configured: cfg.lintCommand,
      // Default universal do Aegis (eslint do pacote): presença interna.
      defaultCommand: hasNode ? ['eslint'] : null,
      presentProbe: (command) => (Array.isArray(cfg.lintCommand) ? presentProbe(command) : true),
    }),
    test: describeCommandState({
      configured: cfg.testCommand,
      defaultCommand: defaultTest,
      presentProbe: (command) => (command[0] === 'node' ? true : presentProbe(command)),
    }),
  };
}

function appendHardRuleCoverageNote(hardRules, notes) {
  if (hardRules.length > 0) {
    notes.push('Cobertura de regras [hard] é heurística (palavras-chave/mecanismos prováveis), não prova mecânica.');
  }
}

function detectDiagnosticsAstLanguages(repositoryRoot, sourceRoots) {
  try {
    return {
      detectedAstLanguages: detectAstLanguages(
        discoverWorkspace(repositoryRoot, { sourceRoots, skipSkeleton: true }).files.map((f) => f.path),
      ),
      astDetectionError: null,
    };
  } catch (err) {
    return { detectedAstLanguages: [], astDetectionError: String(err instanceof Error ? err.message : err) };
  }
}

/**
 * Diagnóstico determinístico de pré-voo para `aegis status`.
 * @param {string} repositoryRoot
 * @param {{ gitTimeoutMs?: number, nodeVersion?: string, pathEnv?: string }} [options]
 */
export function inspectHarnessDiagnostics(repositoryRoot, { gitTimeoutMs = defaultGitTimeoutMs, nodeVersion = process.versions.node, pathEnv = process.env['PATH'] } = {}) {
  // Snapshot antes de qualquer subprocesso git: wrapper de git do ambiente pode
  // mover .git/hooks ao primeiro comando, gerando recomendação falsa de ausência.
  const preCommitHookPresent = existsSync(resolve(repositoryRoot, '.git/hooks/pre-commit'));
  const cfg = loadProjectConfig(repositoryRoot);
  const projectDir = cfg.projectRoot ? resolve(repositoryRoot, cfg.projectRoot) : repositoryRoot;
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const missingRoots = sourceRoots.filter((r) => !existsSync(resolve(repositoryRoot, r)));
  const manifest = readPackageManifest(projectDir, repositoryRoot);
  const pkg = manifest.pkg;
  const packageManager = detectPackageManager(projectDir, pkg);
  const ecosystems = detectEcosystems(projectDir);
  const hasNode = ecosystems.includes('node');

  const lintMode = resolveLintMode(cfg.lintCommand, ecosystems);
  const hasTsconfig = existsSync(resolve(projectDir, 'tsconfig.json')) || existsSync(resolve(projectDir, 'tsconfig.app.json'));
  const commands = buildDiagnosticsCommands({
    cfg, ecosystems, hasTsconfig, pkg, projectDir, repositoryRoot, pathEnv,
  });
  const typecheckReady = commands.typecheck.present === true;
  const testRunner = detectTestRunner(cfg, pkg, ecosystems);
  const extraChecks = cfg.extraChecks.map((c) => c.name);
  const nodeModulesPresent = existsSync(resolve(projectDir, 'node_modules')) || existsSync(resolve(repositoryRoot, 'node_modules'));
  const gitRepo = isGitWorkTree(repositoryRoot, gitTimeoutMs);
  const hasArch = existsSync(resolve(repositoryRoot, 'ARCHITECTURE.md'));

  const { hardRules, archWarning } = loadDiagnosticsHardRules(repositoryRoot, { lintMode, typecheckReady, extraChecks });

  const { warnings, notes } = collectEnvironmentMessages({
    gitRepo, hasNode, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner,
    manifestStatus: manifest.status, commands, packageManager,
  });
  appendHardRuleCoverageNote(hardRules, notes);
  if (archWarning) warnings.push(archWarning);
  appendHardRuleMessages(hardRules, warnings, notes);
  const updateRecommendations = collectUpdateRecommendations(repositoryRoot, { nodeVersion, preCommitHookPresent });
  for (const rec of updateRecommendations) warnings.push(`Atualização recomendada: ${rec}`);

  const { detectedAstLanguages, astDetectionError } = detectDiagnosticsAstLanguages(repositoryRoot, sourceRoots);
  const effectiveAstLanguages = cfg.astLanguages ?? detectedAstLanguages;
  const astAdapters = probeAstAdapters({ astAdapters: cfg.astAdapters, astLanguages: effectiveAstLanguages });

  return {
    projectRoot: cfg.projectRoot,
    ecosystems,
    sourceRoots,
    gitRepo,
    nodeModulesPresent,
    typecheckReady,
    lintMode,
    testRunner,
    packageManager,
    manifestStatus: manifest.status,
    commands,
    astAdapters,
    astLanguages: { selected: cfg.astLanguages, detected: detectedAstLanguages, effective: effectiveAstLanguages, error: cfg.astLanguagesError ?? astDetectionError },
    hardRules,
    hardRuleCoverageBasis: 'heuristic',
    updateRecommendations,
    warnings,
    notes,
  };
}

function validateExplicitProjectRoot(repositoryRoot, explicitProjectRoot) {
  const rel = normalizeRepoRelativePath(repositoryRoot, explicitProjectRoot);
  const topDir = rel ? (rel.split('/')[0] ?? '') : '';
  if (!rel || forbiddenInitRoots.has(topDir) || !existsSync(resolve(repositoryRoot, rel))) {
    throw new Error(`invalid_project_root:${explicitProjectRoot}`);
  }
  return rel;
}

function findNestedPackageRoot(repositoryRoot) {
  for (const base of ['src', 'apps', 'packages']) {
    const checkedBase = resolveSafePathInRoot(base, repositoryRoot);
    if (!checkedBase.ok || !checkedBase.canonicalPath || !existsSync(checkedBase.canonicalPath)) continue;
    const absBase = checkedBase.canonicalPath;
    for (const entry of readdirSync(absBase, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name))) {
      if (entry.isDirectory() && existsSync(resolve(absBase, entry.name, 'package.json'))) {
        return `${base}/${entry.name}`;
      }
    }
  }
  return null;
}

function detectProjectRoot(repositoryRoot, explicitProjectRoot) {
  if (explicitProjectRoot) return validateExplicitProjectRoot(repositoryRoot, explicitProjectRoot);
  const rootPkg = readJsonSafe(resolve(repositoryRoot, 'package.json'), repositoryRoot);
  if (rootPkg && rootPkg.name !== '@farifran/aegis') return null;
  return findNestedPackageRoot(repositoryRoot);
}

function detectExtraChecks(pkg, projectDir) {
  const out = [];
  for (const [name, cmd] of Object.entries(pkg?.scripts ?? {})) {
    if (!/^(?:guardrail|check):/u.test(name) || name === 'guardrail:all' || /audit/iu.test(name) || typeof cmd !== 'string') continue;
    const m = cmd.trim().match(/^node\s+(?:\.\/)?(scripts\/[^\s]+)$/u);
    if (m?.[1] && existsSync(resolve(projectDir, m[1]))) out.push({ name, command: ['node', m[1]] });
  }
  return out;
}

function hasVendoredHarness(repositoryRoot) {
  return existsSync(resolve(repositoryRoot, 'lib/aegis_cli.mjs'));
}

function detectProtectedPaths(projectDir, projectRoot, repositoryRoot = projectDir) {
  const pfx = projectRoot ? `${projectRoot}/` : '';
  const files = [
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
    'bun.lock', 'bun.lockb', 'vercel.json',
    ...eslintConfigCandidates, ...vitestConfigCandidates, ...jestConfigCandidates,
    'vitest.setup.ts', 'vitest.setup.js',
    'tsconfig.json', 'tsconfig.app.json', 'tsconfig.test.json', 'build.js',
    'pyproject.toml', 'poetry.lock', 'uv.lock', 'Pipfile', 'Pipfile.lock',
    'requirements.txt', 'pytest.ini', 'ruff.toml', '.ruff.toml', 'mypy.ini', 'pyrightconfig.json',
  ].filter((f) => existsSync(resolve(projectDir, f))).map((f) => `${pfx}${f}`);
  const dirs = ['scripts', '.github']
    .filter((d) => existsSync(resolve(projectDir, d)))
    .map((d) => `${pfx}${d}/`);
  if (!projectRoot && hasVendoredHarness(repositoryRoot)) {
    // Harness vendorizado não é produto: fora das raízes e protegido.
    dirs.push('lib/');
    if (existsSync(resolve(repositoryRoot, '.agents'))) dirs.push('.agents/');
    if (existsSync(resolve(repositoryRoot, 'aegis'))) files.push('aegis');
  }
  return [...files, ...dirs];
}

function recordModuleSignal(filePath, sourceRoots, modules) {
  const root = sourceRoots.find((r) => r !== '.' && filePath.startsWith(`${r}/`)) ?? '';
  const parts = filePath.slice(root ? root.length + 1 : 0).split('/');
  if (parts.length > 1 && ['services', 'lib', 'domain', 'core', 'api'].includes(parts[0])) {
    const mod = parts.length > 2 ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/${parts[1]}`;
    modules.set(mod, (modules.get(mod) ?? 0) + 1);
  }
}

function scanCodeFileContent(repositoryRoot, filePath, signals) {
  const readRes = readSafeUtf8Text(resolve(repositoryRoot, filePath), { repositoryRoot });
  if (readRes.status !== 'OK' || readRes.text === null) return;
  const { text } = readRes;
  if (/\.(?:innerHTML|insertAdjacentHTML)\b|createContextualFragment|DOMPurify/u.test(text)) signals.hasDomSink = true;
  if (/Date\.now\(\)|new Date\(/u.test(text)) signals.hasDateCalls = true;
  if (/\bindexedDB\b|\bIDBDatabase\b/u.test(text)) signals.hasIndexedDb = true;
  if (/\blocalStorage\b/u.test(text)) signals.hasLocalStorage = true;
  if (/\bnew Worker\b|\.worker\.(?:ts|js)\b|postMessage\s*\(/u.test(text) || /\.worker\.(?:ts|js)$/u.test(filePath)) signals.hasWorker = true;
  if (/AES-GCM|subtle\.encrypt|subtle\.decrypt|ciphertext/iu.test(text)) signals.hasClientCrypto = true;
  if (basename(filePath) === 'sw.js' && /__WB_MANIFEST|serviceWorker|caches\.open|precache/iu.test(text)) signals.hasSw = true;
}

function scanCodeSignals(repositoryRoot, sourceRoots) {
  /** @type {{ hasTs: boolean, hasDomSink: boolean, hasDateCalls: boolean, hasLocales: boolean, hasSw: boolean, hasIndexedDb: boolean, hasLocalStorage: boolean, hasWorker: boolean, hasClientCrypto: boolean, modules: Map<string, unknown>, astLanguages: string[] }} */
  const signals = { hasTs: false, hasDomSink: false, hasDateCalls: false, hasLocales: false, hasSw: false, hasIndexedDb: false, hasLocalStorage: false, hasWorker: false, hasClientCrypto: false, modules: new Map(), astLanguages: [] };
  const discovery = discoverWorkspace(repositoryRoot, { sourceRoots, skipSkeleton: true });
  for (const file of discovery.files) {
    if (file.kind !== 'UTF8_TEXT') continue;
    if (/(?:^|\/)locales\/[^/]+\.json$/u.test(file.path)) signals.hasLocales = true;
    if (!executableCodeExtensionPattern.test(file.path) || isProductTestPath(file.path)) continue;
    if (/\.(?:ts|tsx|mts|cts)$/u.test(file.path)) signals.hasTs = true;
    recordModuleSignal(file.path, sourceRoots, signals.modules);
    if (jsTsExtRe.test(file.path)) scanCodeFileContent(repositoryRoot, file.path, signals);
  }
  appendRootLocaleAndSwSignals(repositoryRoot, signals);
  signals.astLanguages = detectAstLanguages(discovery.files.map((f) => f.path));
  return signals;
}

function appendRootLocaleAndSwSignals(repositoryRoot, signals) {
  // Locales/SW vivem na raiz mesmo quando sourceRoots é src/: não depender do scan.
  try {
    if (readdirSync(resolve(repositoryRoot, 'locales')).some((f) => f.endsWith('.json'))) signals.hasLocales = true;
  } catch { /* sem locales na raiz */ }
  if (signals.hasSw || !existsSync(resolve(repositoryRoot, 'sw.js'))) return;
  const sw = readTextSafe(resolve(repositoryRoot, 'sw.js'), repositoryRoot);
  if (/__WB_MANIFEST|serviceWorker|caches\.open|precache/iu.test(sw)) signals.hasSw = true;
}


// Intenção arquitetural vive em README/AGENTS/docs, não só no código.
// Sinal forte/explícito vira regra; sinal fraco vira pergunta, nunca [hard] no chute.
function scanArchitectureDocs(repositoryRoot, projectDir) {
  const candidates = [
    'README.md', 'README.en.md', 'README.es.md', 'AGENTS.md', 'CLAUDE.md',
    'docs/ARCHITECTURE.md',
  ];
  const found = [];
  let text = '';
  const seen = new Set();
  for (const base of [projectDir, repositoryRoot]) {
    for (const rel of candidates) {
      const abs = resolve(base, rel);
      if (seen.has(abs)) continue;
      seen.add(abs);
      const body = readTextSafe(abs, repositoryRoot);
      if (!body) continue;
      if (!found.includes(rel)) found.push(rel);
      text += `\n${body.slice(0, 262144)}`;
    }
  }
  const has = (re) => re.test(text);
  return {
    files: found,
    explicitLocalFirst: text.split('\n').some((line) => /\blocal[-\s]?first\b|\boffline[-\s]?first\b/iu.test(line) && !/(?:não|nao|not|never|nunca|sem)\s+(?:é\s+|eh\s+|is\s+)?(?:um\s+|uma\s+|a\s+)?(?:local|offline)[-\s]?first/iu.test(line)),
    indexedDb: has(/\bIndexedDB\b/u),
    encryptedSync: has(/(?:sync|sincroniza\w*)[^.\n]{0,100}(?:criptograf|encrypt|AES-GCM|ciphertext|E2E)|(?:criptograf|encrypt|AES-GCM|ciphertext|E2E)[^.\n]{0,100}(?:sync|sincroniza\w*)/iu),
    syncOptIn: has(/(?:sync|sincroniza\w*)[^.\n]{0,60}(?:opt[-\s]?in|opcional|optional)|(?:opt[-\s]?in|opcional|optional)[^.\n]{0,60}(?:sync|sincroniza\w*)/iu),
    offline: has(/\boffline\b|service worker/iu),
    worker: has(/web worker|worker[^.\n]{0,60}(?:criptograf|crypto|merge|CPU)|(?:criptograf|crypto|merge|CPU)[^.\n]{0,60}worker/iu),
    accessibility: has(/acessibilidade|accessibility|\bA11y\b|\bARIA\b/iu),
    layered: has(/(?:UI|apresenta\w*)[^.\n]{0,80}(?:dom[ií]nio|domain)[^.\n]{0,80}(?:infra|persist|sync)|camadas[^.\n]{0,80}(?:UI|dom[ií]nio|infra)/iu),
    deterministicTime: has(/tempo determin[ií]stico|deterministic time|timestamp[^.\n]{0,60}(?:par[aâ]metro|parameter|expl[ií]cit)/iu),
    noMandatoryBackend: has(/sem backend obrigat[oó]rio|no mandatory backend|serverless[^.\n]{0,60}opcional|backend[^.\n]{0,60}(?:opcional|optional)/iu),
  };
}

function localFirstConfidence(signals, docs) {
  const checks = [
    [docs.explicitLocalFirst, 'local-first explícito na documentação'],
    [signals.hasIndexedDb || docs.indexedDb, 'IndexedDB'],
    [!signals.hasIndexedDb && !docs.indexedDb && signals.hasLocalStorage, 'localStorage'],
    [docs.encryptedSync || signals.hasClientCrypto, 'sync/criptografia no cliente'],
    [docs.syncOptIn, 'sync opt-in'],
    [signals.hasSw || docs.offline, 'offline/service worker'],
    [docs.noMandatoryBackend, 'backend não obrigatório'],
  ];
  const evidence = checks.filter(([ok]) => ok).map(([, label]) => label);
  const independent = evidence.filter((e) => !e.startsWith('local-first')).length;
  let level = 'none';
  if (docs.explicitLocalFirst || independent >= 3) level = 'high';
  else if (independent >= 1) level = 'low';
  return { level, evidence };
}

function hasStrictTsConfig(repositoryRoot, projectDir) {
  return ['tsconfig.json', 'tsconfig.app.json'].some((rel) => {
    const body = readTextSafe(resolve(projectDir, rel), repositoryRoot);
    return /"strict"\s*:\s*true/u.test(body);
  });
}

function buildNonNodeStackRule(frameworks, ecosystems) {
  const labels = [];
  if (ecosystems.includes('python')) labels.push('Python');
  const langLabel = labels.join(' / ');
  if (frameworks.length) {
    return `- \`STACK-RUNTIME\` [default]: Manter a stack ${langLabel} atual (${frameworks.join(', ')}); novas dependências exigem aprovação humana.`;
  }
  return `- \`VANILLA-FIRST\` [default]: ${langLabel} nativo (stdlib-first); evitar novas dependências externas sem aprovação humana.`;
}

function buildStackRule(frameworks, hasTs, ecosystems) {
  if (ecosystems.length > 0 && !ecosystems.includes('node')) {
    return buildNonNodeStackRule(frameworks, ecosystems);
  }
  if (frameworks.length) {
    return `- \`STACK-RUNTIME\` [default]: Manter a stack atual (${frameworks.join(', ')}); novas dependências exigem aprovação humana.`;
  }
  return `- \`VANILLA-FIRST\` [default]: ${hasTs ? 'TypeScript' : 'JavaScript'} nativo sem frameworks UI externos; evitar novas dependências sem aprovação.`;
}

function strictTypesRule({ strictTs, hasTs, hasPythonTypecheck }) {
  if (strictTs) return '- `STRICT-TYPES` [hard]: Tipagem estrita (strict no tsconfig), sem `any` novo nem `catch` vazio; falhas e conflitos sempre explícitos.';
  if (hasTs) return '- `STRICT-TYPES` [default]: Manter tipagem TypeScript válida, sem `any` novo nem `catch` vazio sem justificativa.';
  if (hasPythonTypecheck) return '- `STRICT-TYPES` [hard]: Manter tipagem estática Python válida sob typecheck, sem `# type: ignore` cego.';
  return null;
}

function parityLabels(signals, extraChecks) {
  return [
    ...(signals.hasLocales ? ['paridade de locales'] : []),
    ...(signals.hasSw ? ['manifestos offline/SW'] : []),
    ...(extraChecks.length ? ['guardrails ativos'] : []),
  ];
}

function deterministicTimeRule(docs, signals) {
  if (docs.deterministicTime) return '- `DETERMINISTIC-TIME` [hard] [forbid: Date.now(), new Date()]: Lógica pura de domínio recebe timestamp/data por parâmetro explícito.';
  // Presença de relógio não prova a regra oposta: preferência, sem forbid.
  if (signals.hasDateCalls) return '- `DETERMINISTIC-TIME` [default]: Em lógica pura de domínio, preferir timestamp/data por parâmetro explícito a relógio escondido.';
  return null;
}

function collectDetectedArchitectureRules({ signals, docs, localFirst, strictTs, deps, extraChecks, mods, hasPythonTypecheck, dataAnswer }) {
  const out = [];
  if (localFirst.level === 'high' && dataAnswer !== 'cloud-ok') {
    out.push('- `LOCAL-FIRST` [hard]: Dados do usuário ficam locais por padrão e o app funciona offline; sync só opt-in e cifrado no cliente (servidor guarda ciphertext, sem a chave); nenhuma telemetria ou envio externo sem exceção humana explícita.');
  }
  if (signals.hasDomSink || 'dompurify' in deps) {
    out.push('- `NO-UNSAFE-HTML` [hard] [forbid: innerHTML, insertAdjacentHTML, createContextualFragment]: Proibido em sinks DOM de usuário/IA; usar sanitização explícita + `replaceChildren` ou `textContent`.');
  }
  const timeRule = deterministicTimeRule(docs, signals);
  if (timeRule) out.push(timeRule);
  const strictRule = strictTypesRule({ strictTs, hasTs: signals.hasTs, hasPythonTypecheck });
  if (strictRule) out.push(strictRule);
  const parity = parityLabels(signals, extraChecks);
  if (parity.length) {
    out.push(`- \`GUARDRAILS-AND-PARITY\` [hard]: Preservar ${parity.join(', ')} sem desabilitá-los.`);
  }
  appendOptionalArchitectureRules(out, { signals, docs, mods });
  return out;
}

function appendOptionalArchitectureRules(out, { signals, docs, mods }) {
  if (signals.hasWorker || docs.worker) {
    out.push('- `WORKER-OFFLOAD` [default]: Trabalho pesado de CPU (criptografia, merge, parsing) fica fora da main thread, em Web Worker.');
  }
  if (docs.layered) {
    out.push('- `LAYERED-BOUNDARIES` [default]: Respeitar as camadas existentes (UI/render, domínio/estado, infraestrutura de persistência/sync); regra de negócio não mora na UI nem na infraestrutura.');
  }
  if (docs.accessibility && signals.hasLocales) {
    out.push('- `ACCESSIBILITY-I18N` [default]: Preservar acessibilidade (semântica, ARIA, teclado/foco) e paridade de idiomas em toda mudança de UI.');
  }
  if (mods.length) {
    out.push(`- \`PARSIMONY\` [default]: Reusar módulos existentes (${mods.join(', ')}) antes de criar novos.`);
  }
}

// Perguntas de intenção não detectável no código: o agente da IDE as faz no chat
// (ask-questions) e devolve as respostas via `init --yes --answers <arquivo.json>`.
// Cada valor mapeia para uma regra fixa (ou nenhuma, em skip): sem redação livre do modelo.
const initIntentQuestions = [
  {
    id: 'data',
    question: 'Como os dados do produto devem ser tratados?',
    explanation: 'Define onde os dados do usuário podem viver e para onde podem sair. Local-first reduz o risco de vazamento e de dependência de serviços externos, mas impede sincronização em nuvem sem exceção explícita. Nuvem permitida exige integrações explícitas e documentadas.',
    recommended: 'local-first',
    recommendedReason: 'Preserva privacidade e funciona offline por padrão; a nuvem continua possível por exceção humana.',
    options: [
      { value: 'local-first', label: 'Local-first: dados ficam no dispositivo, sem telemetria' },
      { value: 'cloud-ok', label: 'Nuvem permitida via integrações explícitas' },
      { value: 'skip', label: 'Não definir agora' },
    ],
    rules: {
      'local-first': '- `LOCAL-FIRST` [hard]: Dados do usuário ficam locais por padrão; nenhuma telemetria ou envio externo sem exceção humana explícita.',
      'cloud-ok': '- `DATA-EGRESS` [default]: Envio de dados para serviços externos só por integrações explícitas e documentadas; segredos e PII nunca em logs.',
    },
  },
  {
    id: 'dependencies',
    question: 'Qual a política para dependências novas?',
    explanation: 'Define se o modelo pode adicionar, remover ou trocar dependências. Dependências novas ampliam a superfície de ataque e o custo de manutenção; congelar tudo é o mais seguro, mas trava até atualizações de segurança. Aprovação humana equilibra: nada entra sem você revisar o porquê.',
    recommended: 'approval',
    recommendedReason: 'Equilíbrio entre segurança e evolução: atualizações passam por você, sem travar o projeto.',
    options: [
      { value: 'freeze', label: 'Congeladas: nenhuma mudança sem exceção humana' },
      { value: 'approval', label: 'Novas dependências exigem aprovação humana' },
      { value: 'skip', label: 'Não definir agora' },
    ],
    rules: {
      freeze: '- `DEPENDENCY-FREEZE` [hard]: Não adicionar, remover ou trocar dependências sem exceção humana explícita.',
      approval: '- `DEPENDENCY-APPROVAL` [default]: Novas dependências exigem aprovação humana e justificativa de por que stdlib/código existente não resolve.',
    },
  },
  {
    id: 'boundaries',
    question: 'Como devem ser as fronteiras internas do código?',
    explanation: 'Define como o código se organiza por dentro. Domínio puro separa a lógica de infraestrutura, UI e rede, o que facilita testes e reuso, mas exige disciplina nas bordas. Modular é mais leve: respeita as fronteiras que já existem sem impor uma arquitetura nova.',
    recommended: 'modular',
    recommendedReason: 'Aproveita a estrutura que o projeto já tem, sem impor uma reescrita das bordas.',
    options: [
      { value: 'domain-pure', label: 'Domínio puro: lógica sem infraestrutura, UI ou rede' },
      { value: 'modular', label: 'Modular: módulos só se comunicam por interfaces públicas' },
      { value: 'skip', label: 'Não definir agora' },
    ],
    rules: {
      'domain-pure': '- `DOMAIN-PURITY` [hard]: Domínio/lógica pura não importa infraestrutura, UI ou rede; efeitos ficam nas bordas.',
      modular: '- `MODULE-BOUNDARIES` [default]: Respeitar fronteiras entre módulos existentes; comunicação entre módulos só por interfaces públicas.',
    },
  },
];

/** @param {string} repositoryRoot @param {boolean} force @param {{ level: string, evidence: any[] }} [localFirst] */
function initQuestionsFor(repositoryRoot, force, localFirst = { level: 'none', evidence: [] }) {
  const archWillBePreserved = existsSync(resolve(repositoryRoot, 'ARCHITECTURE.md')) && !force;
  return archWillBePreserved ? [] : publicInitQuestions(localFirst);
}

/** @param {{ level: string, evidence: any[] }} [localFirst] */
function publicInitQuestions(localFirst = { level: 'none', evidence: [] }) {
  return initIntentQuestions
    // Documentação já respondeu local-first com confiança alta: não reperguntar.
    .filter((q) => !(q.id === 'data' && localFirst.level === 'high'))
    .map(({
      id, question, explanation, recommended, recommendedReason, options,
    }) => ({
      id, question,
      explanation: id === 'data' && localFirst.level === 'low'
        ? `${explanation} Sinal fraco detectado (${localFirst.evidence.join(', ')}): confirme a intenção — ele não virou regra dura no chute.`
        : explanation,
      recommended, recommendedReason,
      options: options.map((o) => ({ ...o })),
    }));
}

/**
 * Valida respostas estruturadas do init (fail-closed) e devolve as regras fixas.
 * @param {unknown} answers
 * @returns {string[]}
 */
function intentRulesFromAnswers(answers) {
  if (answers === null || answers === undefined) return [];
  if (typeof answers !== 'object' || Array.isArray(answers)) {
    throw new Error('invalid_init_answers:not_an_object');
  }
  for (const id of Object.keys(answers)) {
    if (!initIntentQuestions.some((item) => item.id === id)) {
      throw new Error(`invalid_init_answers:${id}`);
    }
  }
  const rules = [];
  for (const q of initIntentQuestions) {
    const value = answers[q.id];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !q.options.some((o) => o.value === value)) {
      throw new Error(`invalid_init_answers:${q.id}`);
    }
    if (q.rules[value]) rules.push(q.rules[value]);
  }
  return rules;
}

function buildArchitectureDraft({ projectName, sourceRoots, pkg, pyMeta, ecosystems, signals, docs, localFirst, strictTs, extraChecks, hasPythonTypecheck, intentRules = /** @type {string[]} */ ([]), dataAnswer }) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const frameworks = [...new Set([
    ...knownFrameworks.filter((d) => d in deps),
    ...(pyMeta?.frameworks ?? []),
  ])];
  const rootLabel = sourceRootsLabel(sourceRoots);
  const mods = [...signals.modules.entries()]
    .sort((a, b) => Number(b[0].startsWith('services/')) - Number(a[0].startsWith('services/')) || b[1] - a[1] || compareCodeUnits(a[0], b[0]))
    .slice(0, 4).map(([mod]) => mod);

  const rules = [
    `- \`PRODUCT-BOUNDARY\` [hard]: Alterar apenas produto/testes em ${rootLabel}; nunca editar arquivos protegidos ou o harness sem exceção humana.`,
    buildStackRule(frameworks, signals.hasTs, ecosystems),
    ...collectDetectedArchitectureRules({ signals, docs, localFirst, strictTs, deps, extraChecks, mods, hasPythonTypecheck, dataAnswer }),
    // Resposta humana local-first não duplica a regra detectada com confiança alta.
    ...intentRules.filter((rule) => !(localFirst.level === 'high' && rule.includes('`LOCAL-FIRST`'))),
  ];

  return [
    ARCHITECTURE_DRAFT_MARKER,
    '> **RASCUNHO — planta gerada pelo init, ainda não aprovada pelo dono.**',
    '> As regras abaixo NÃO são lei e não são cobradas até a aprovação: revise/edite, troque o marcador `architecture-status=draft` por `architecture-status=approved` no topo e só então commite este arquivo.',
    '',
    '<!--',
    'GUIA DE ESTRUTURA — ARCHITECTURE.md (comentários HTML são removidos pelo parser: 0 tokens no brief.md)',
    'Sintaxe: `- `ID-UPPER-KEBAB` [hard|default] [forbid: tok1, tok2]: regra objetiva`',
    '-->',
    '',
    `# Arquitetura do Produto — ${projectName} (${rootLabel})`,
    '',
    '## Regras',
    '',
    ...rules,
    '',
  ].join('\n');
}

function eslintDeclared(deps, rootDeps, pkg, rootPkg) {
  return Boolean(deps.eslint) || Boolean(rootDeps.eslint)
    || scriptMentions(pkg, 'lint', 'eslint') || scriptMentions(rootPkg, 'lint', 'eslint');
}

function detectInitLintCommand(projectDir, projectRoot, pyMeta, { pkg, deps, packageManager, repositoryRoot }) {
  if (pyMeta.hasRuff) return { command: ['ruff', 'check', '.'], warning: null };
  const candidates = eslintConfigCandidates;
  const projectEslint = firstExistingFile(projectDir, candidates);
  // Config sozinha não ancora, e binário em node_modules/.bin também não:
  // ele pode ter vindo do próprio Aegis (deps opcionais) ou de dependência
  // transitiva — ancorar nele roda eslint pela 1ª vez sobre config órfã que
  // o projeto nunca executou (caso Askesis: 340 avisos antigos na instalação).
  // Só ancora o que o projeto declarou: dep eslint ou script lint com eslint.
  const rootPkg = repositoryRoot && repositoryRoot !== projectDir ? readJsonSafe(resolve(repositoryRoot, 'package.json'), repositoryRoot) : null;
  const rootDeps = readPackageDeps(rootPkg);
  const eslintAnchored = eslintDeclared(deps, rootDeps, pkg, rootPkg);
  if (projectEslint && eslintAnchored) {
    return { command: execBinCommand(packageManager.name, 'eslint', ['--config', projectEslint, '.']), warning: null };
  }
  const orphanWarning = projectEslint
    ? `Config de eslint (${projectEslint}) sem eslint declarado nas dependências nem no script lint: tratada como órfã e NÃO executada na instalação; declare eslint no projeto para ativá-la ou remova a config morta.`
    : null;
  if (typeof pkg?.scripts?.lint === 'string' && pkg.scripts.lint.trim()) {
    return { command: runScriptCommand(packageManager.name, 'lint'), warning: orphanWarning };
  }
  return { command: undefined, warning: orphanWarning };
}

function detectPythonTestCommand(projectDir) {
  if (existsSync(resolve(projectDir, 'uv.lock'))) return ['uv', 'run', 'pytest'];
  if (existsSync(resolve(projectDir, 'poetry.lock'))) return ['poetry', 'run', 'pytest'];
  if (existsSync(resolve(projectDir, 'Pipfile.lock'))) return ['pipenv', 'run', 'pytest'];
  return ['pytest'];
}

function isPlaceholderTestScript(value) {
  return typeof value !== 'string' || !value.trim()
    || /no test specified/iu.test(value);
}

function detectInitTestCommand({ projectDir, deps, ecosystems, pyMeta, pkg, packageManager }) {
  const vitestAnchored = Boolean(deps.vitest) || scriptMentions(pkg, 'test', 'vitest');
  if (vitestAnchored) {
    return execBinCommand(packageManager.name, 'vitest', ['run', '--reporter=dot', '--silent']);
  }
  const jestAnchored = Boolean(deps.jest) || scriptMentions(pkg, 'test', 'jest');
  if (jestAnchored) return execBinCommand(packageManager.name, 'jest', []);
  if (ecosystems.includes('node') && !isPlaceholderTestScript(pkg?.scripts?.test)) {
    return runScriptCommand(packageManager.name, 'test');
  }
  if (ecosystems.includes('python') && (pyMeta.hasPytest || existsSync(resolve(projectDir, 'tests')))) {
    return detectPythonTestCommand(projectDir);
  }
  return undefined;
}

function detectInitTypecheckCommand({ projectDir, pkg, deps, pyMeta, packageManager }) {
  if (typeof pkg?.scripts?.typecheck === 'string' && pkg.scripts.typecheck.trim()) {
    return runScriptCommand(packageManager.name, 'typecheck');
  }
  if (deps.typescript && existsSync(resolve(projectDir, 'tsconfig.json'))) {
    return execBinCommand(packageManager.name, 'tsc', ['--noEmit']);
  }
  if (deps.typescript && existsSync(resolve(projectDir, 'tsconfig.app.json'))) {
    return execBinCommand(packageManager.name, 'tsc', ['-p', 'tsconfig.app.json', '--noEmit']);
  }
  if (pyMeta.hasMypy) return ['mypy', '.'];
  if (pyMeta.hasPyright) return ['pyright'];
  return undefined;
}

function findPythonPackageDirs(repositoryRoot) {
  const out = [];
  for (const entry of readdirSync(repositoryRoot, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || forbiddenInitRoots.has(entry.name) || entry.name === 'tests' || entry.name === 'test') {
      continue;
    }
    if (existsSync(resolve(repositoryRoot, entry.name, '__init__.py'))) out.push(entry.name);
  }
  return out;
}

function detectDefaultProductRoots(repositoryRoot, ecosystems) {
  if (existsSync(resolve(repositoryRoot, 'src'))) return ['src'];
  const detected = ['app', 'lib', 'pkg']
    .filter((dir) => existsSync(resolve(repositoryRoot, dir)))
    .filter((dir) => dir !== 'lib' || !hasVendoredHarness(repositoryRoot));
  if (detected.length > 0) return detected;
  if (ecosystems.includes('python')) {
    const pyDirs = findPythonPackageDirs(repositoryRoot);
    if (pyDirs.length > 0) return pyDirs;
  }
  if (hasRootLayoutCode(repositoryRoot)) return ['.'];
  return ['src'];
}

function detectInitSourceRoots(repositoryRoot, projectRoot, ecosystems) {
  if (projectRoot) return [projectRoot];
  const configured = loadProjectConfig(repositoryRoot).sourceRoots;
  if (configured?.length || process.env['AEGIS_SRC_DIRS']) return resolveSourceRoots(repositoryRoot);

  const roots = detectDefaultProductRoots(repositoryRoot, ecosystems);
  if (existsSync(resolve(repositoryRoot, 'tests')) && !roots.includes('tests') && ecosystems.some((e) => e !== 'node')) {
    roots.push('tests');
  }
  return [...new Set(roots)].sort();
}

/** @param {{ projectRoot: any, sourceRoots: any, protectedPaths: any, typecheckCommand: any, lintCommand: any, testCommand: any, extraChecks: any, astLanguages?: string[] }} options */
function buildInitProjectConfig({ projectRoot, sourceRoots, protectedPaths, typecheckCommand, lintCommand, testCommand, extraChecks, astLanguages = [] }) {
  const cfg = projectRoot ? { projectRoot, sourceRoots } : { sourceRoots };
  if (protectedPaths.length) cfg.protectedPaths = protectedPaths;
  if (typecheckCommand) cfg.typecheckCommand = typecheckCommand;
  if (lintCommand) cfg.lintCommand = lintCommand;
  if (testCommand) cfg.testCommand = testCommand;
  if (extraChecks.length) cfg.extraChecks = extraChecks;
  // Só linguagens presentes: Askesis TS/JS grava [typescript], sem Python.
  cfg.astLanguages = astLanguages;
  return cfg;
}

function readPackageDeps(pkg) {
  return { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}), ...(pkg?.optionalDependencies ?? {}), ...(pkg?.peerDependencies ?? {}) };
}

function detectInitCommands({ projectDir, projectRoot, pkg, ecosystems, repositoryRoot, packageManager }) {
  const deps = readPackageDeps(pkg);
  const pyMeta = readPyprojectMetadata(projectDir, repositoryRoot);
  const lint = detectInitLintCommand(projectDir, projectRoot, pyMeta, { pkg, deps, packageManager, repositoryRoot });
  return {
    pyMeta,
    typecheckCommand: detectInitTypecheckCommand({ projectDir, pkg, deps, pyMeta, packageManager }),
    lintCommand: lint.command,
    lintWarning: lint.warning,
    testCommand: detectInitTestCommand({ projectDir, deps, ecosystems, pyMeta, pkg, packageManager }),
  };
}


// Detecção de host/IDE p/ instalar só o adaptador dele: marcadores do
// workspace + variáveis de ambiente do agente em execução; --ide explícito
// vence. Sinais confiáveis apenas: CODEX_HOME, por exemplo, é só onde a
// config mora (pode estar no perfil do shell) e não prova Codex rodando.
// `.agents/` sozinho é genérico (vários agentes usam): sinal fraco, nunca
// basta p/ escrever adaptador/MCP global. Ambíguo não adivinha: nenhum
// adaptador, nenhuma config global, pergunta guiada com opções fechadas.
const ideSignals = [
  { name: 'muse', markers: ['.muse'], weakMarkers: [], envVars: ['MUSE_AGENT', 'MUSE_SESSION', 'HATCH_API_SOCKET'], adapter: null },
  { name: 'opencode', markers: ['.opencode', 'opencode.json', 'opencode.jsonc'], weakMarkers: [], envVars: ['OPENCODE'], adapter: 'opencode-plugin' },
  { name: 'antigravity', markers: ['.agents/hooks.json'], weakMarkers: ['.agents'], envVars: ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID'], adapter: 'antigravity-hooks' },
  { name: 'claude', markers: ['.claude', 'CLAUDE.md'], weakMarkers: [], envVars: ['CLAUDECODE', 'CLAUDE_CODE'], adapter: 'claude-hooks' },
  { name: 'cursor', markers: ['.cursor', '.cursorrules'], weakMarkers: [], envVars: ['CURSOR_AGENT'], adapter: 'cursor-hooks' },
  { name: 'codex', markers: ['.codex'], weakMarkers: [], envVars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX'], adapter: null },
];

function detectExplicitIde(repositoryRoot, explicitIde) {
  const names = [...new Set(String(explicitIde).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (names.length === 1 && names[0] === 'none') {
    return { name: 'none', hosts: [], evidence: ['--ide none'], adapter: null, warning: null, files: [], candidates: [], ambiguous: false, question: null };
  }
  if (!names.length || names.includes('none')) throw new Error(`invalid_ide:${explicitIde}`);
  const parts = names.map((name) => {
    if (name.startsWith('other:')) {
      const manual = name.slice(6);
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(manual)) throw new Error(`invalid_ide:${explicitIde}`);
      return { name: manual, evidence: [`--ide other:${manual}`], adapter: null, warning: null, files: [], candidates: [manual], ambiguous: false, question: null };
    }
    const known = ideSignals.find((item) => item.name === name);
    if (!known) throw new Error(`invalid_ide:${name} (use other:<nome> para ambiente manual)`);
    return finishIdeDetection(repositoryRoot, known, [`--ide ${name}`]);
  });
  if (parts.length === 1 && parts[0]) return { ...parts[0], hosts: [parts[0].name] };
  const first = parts[0];
  if (!first) throw new Error('invalid_ide: empty');
  return { name: first.name, hosts: parts.map((x) => x.name), evidence: parts.flatMap((x) => x.evidence), adapter: parts.map((x) => x.adapter).filter(Boolean).join(',') || null, warning: parts.map((x) => x.warning).filter(Boolean).join(' ') || null, files: [...new Set(parts.flatMap((x) => x.files))], candidates: parts.map((x) => x.name), ambiguous: false, question: null };
}

function ambiguousIde(found, reason) {
  const candidates = found.map(({ item }) => item.name);
  const evidence = found.flatMap(({ item, evidence: ev }) => ev.map((e) => `${item.name}: ${e}`));
  const question = hostAmbiguityQuestion(candidates, aegisCommand);
  return {
    name: null, evidence, adapter: null, files: [], candidates, ambiguous: true, question,
    warning: `IDE/host ambíguo (${candidates.join(', ')}; ${reason}): nenhum adaptador instalado e nada escrito nas configs globais. ${question?.question ?? ''} Responda rodando uma das opções: ${(question?.options ?? []).map((o) => o.command).join(' | ')}.`,
  };
}

function ideEvidence(repositoryRoot, item, env) {
  return [
    ...item.markers.filter((m) => existsSync(resolve(repositoryRoot, m))).map((m) => `marcador ${m}`),
    ...item.envVars.filter((v) => env[v] && !['0', 'false', 'no'].includes(String(env[v]).trim().toLowerCase())).map((v) => `ambiente ${v}`),
  ];
}

function detectIde(repositoryRoot, { explicitIde = null, env = process.env } = {}) {
  if (explicitIde !== null) return detectExplicitIde(repositoryRoot, explicitIde);
  const found = [];
  const weakOnly = [];
  for (const item of ideSignals) {
    const evidence = ideEvidence(repositoryRoot, item, env);
    if (evidence.length) { found.push({ item, evidence }); continue; }
    const weak = item.weakMarkers.filter((m) => existsSync(resolve(repositoryRoot, m)))
      .map((m) => `marcador fraco ${m} (genérico, não basta sozinho)`);
    if (weak.length) weakOnly.push({ item, evidence: weak });
  }
  return resolveDetectedIde(repositoryRoot, found, weakOnly);
}

function resolveDetectedIde(repositoryRoot, found, weakOnly) {
  if (found.length === 0 && weakOnly.length === 0) {
    const question = hostAmbiguityQuestion([], aegisCommand); return { name: null, hosts: [], evidence: [], adapter: null, warning: `IDE não detectada (sem marcadores/ambiente): nenhum adaptador instalado. ${question.question} Opções: ${question.options.map((o) => o.command).join(' | ')}.`, files: [], candidates: [], ambiguous: false, question };
  }
  if (found.length === 0) return ambiguousIde(weakOnly, 'só sinal fraco');
  if (found.length > 1) return ambiguousIde(found, 'sinais de mais de um host');
  const only = found[0];
  if (!only) throw new Error('unreachable_ide_detection');
  return finishIdeDetection(repositoryRoot, only.item, only.evidence);
}

function finishIdeDetection(repositoryRoot, item, evidence) {
  const base = { name: item.name, hosts: [item.name], evidence, candidates: [item.name], ambiguous: false, question: null };
  if (!item.adapter) return { ...base, adapter: null, warning: null, files: [] };
  // O adaptador gerado é um shim fino p/ o pacote instalado; sem o pacote em
  // node_modules ele apontaria p/ caminho inexistente, então não instalar.
  const packageInstalled = existsSync(resolve(repositoryRoot, 'node_modules/@farifran/aegis/package.json'));
  if (!packageInstalled) {
    return { ...base, adapter: null, warning: `IDE ${item.name} detectada, mas @farifran/aegis não está em node_modules: adaptador não instalado (instale o pacote e rode init de novo).`, files: [] };
  }
  return { ...base, adapter: item.adapter, warning: null, files: adapterFilesFor(item.adapter).map((f) => f.rel) };
}

const hookShimCommand = 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs';

function buildClaudeHooksJson() {
  return `${JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'Edit|Write|MultiEdit|Bash|Read|Grep|Glob|NotebookRead',
          hooks: [{ type: 'command', command: hookShimCommand, timeout: 15 }],
        },
      ],
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: hookShimCommand, timeout: 30 }] },
      ],
      Stop: [
        { hooks: [{ type: 'command', command: hookShimCommand, timeout: stopHookTimeoutSeconds }] },
      ],
      PreCompact: [
        { hooks: [{ type: 'command', command: hookShimCommand, timeout: 15 }] },
      ],
    },
  }, null, 2)}\n`;
}

function buildCursorHooksJson() {
  return `${JSON.stringify({
    version: 1,
    hooks: {
      preToolUse: [{ command: hookShimCommand, timeout: 15 }],
      stop: [{ command: hookShimCommand, timeout: stopHookTimeoutSeconds }],
    },
  }, null, 2)}\n`;
}

function adapterFilesFor(adapter) {
  if (adapter === 'opencode-plugin') {
    return [{
      rel: '.opencode/plugins/aegis-brief.js',
      content: "// Shim gerado por `aegis init`: o plugin real vive no pacote instalado.\nexport { AegisBriefPlugin, default } from '../../node_modules/@farifran/aegis/.opencode/plugins/aegis-brief.mjs';\n",
    }];
  }
  if (adapter === 'antigravity-hooks') {
    // Fonte única: o hooks.json versionado que vai no pacote.
    const hooksJson = readFileSync(new URL('../../.agents/hooks.json', import.meta.url), 'utf8');
    return [
      { rel: '.agents/hooks.json', content: hooksJson },
      {
        rel: '.agents/aegis_hook.mjs',
        content: "// Shim gerado por `aegis init`: o hook real vive no pacote instalado.\nawait import('../node_modules/@farifran/aegis/.agents/aegis_hook.mjs');\n",
      },
    ];
  }
  if (adapter === 'claude-hooks') {
    return [{ rel: '.claude/settings.json', content: buildClaudeHooksJson() }];
  }
  if (adapter === 'cursor-hooks') {
    return [{ rel: '.cursor/hooks.json', content: buildCursorHooksJson() }];
  }
  return [];
}


// Entorno desatualizado (detectável localmente, sem rede) gera recomendação de
// atualização — nunca atualização automática. Sem consultar registro npm:
// o pacote ainda não está publicado lá.
function agentsBlockRecommendation(repositoryRoot) {
  const agents = readTextSafe(resolve(repositoryRoot, 'AGENTS.md'), repositoryRoot);
  if (!agents.includes('<!-- aegis:begin -->')) {
    return 'Bloco do Aegis ausente no AGENTS.md: rode `aegis init --yes` para adicioná-lo.';
  }
  const block = agents.slice(agents.indexOf('<!-- aegis:begin -->'), agents.indexOf('<!-- aegis:end -->') + '<!-- aegis:end -->'.length);
  // Aprovar a planta (draft -> approved) não torna o bloco desatualizado.
  const normalizeStatus = (text) => text.replaceAll(AGENTS_DRAFT_MARKER, '').replaceAll(AGENTS_APPROVED_MARKER, '');
  return normalizeStatus(block).trim() === normalizeStatus(agentsBlock).trim() ? null
    : 'Bloco do Aegis no AGENTS.md difere da versão atual: revise e atualize o bloco entre os marcadores aegis:begin/end.';
}

function legacyOpencodeShimRecommendation(repositoryRoot) {
  const legacyPath = resolve(repositoryRoot, '.opencode/plugins/aegis-brief.mjs');
  const modernPath = resolve(repositoryRoot, '.opencode/plugins/aegis-brief.js');
  if (!existsSync(legacyPath) || existsSync(modernPath)) return null;
  const legacyText = readTextSafe(legacyPath, repositoryRoot);
  if (!legacyText.includes('Shim gerado por `aegis init`')) return null;
  return 'Adaptador .opencode/plugins/aegis-brief.mjs difere da versão atual (OpenCode v2 ignora *.mjs): migre para .opencode/plugins/aegis-brief.js.';
}

function adapterRecommendations(repositoryRoot) {
  const recommendations = [];
  const legacyOpencodeRec = legacyOpencodeShimRecommendation(repositoryRoot);
  if (legacyOpencodeRec) recommendations.push(legacyOpencodeRec);
  for (const adapter of ['opencode-plugin', 'antigravity-hooks', 'claude-hooks', 'cursor-hooks']) {
    for (const file of adapterFilesFor(adapter)) {
      const current = readTextSafe(resolve(repositoryRoot, file.rel), repositoryRoot);
      const isManagedShim = current.includes('Shim gerado por `aegis init`')
        || current.includes(hookShimCommand)
        || (file.rel === '.agents/hooks.json' && current.includes('"aegis-integrity-gate"'));
      if (isManagedShim && current !== file.content) {
        recommendations.push(`Adaptador ${file.rel} difere do gerado pela versão atual: atualize-o (init --force mescla/faz backup do adaptador e sobrescreve config e ARCHITECTURE.md; revise antes).`);
      }
    }
  }
  return recommendations;
}

/** @param {string} repositoryRoot @param {{ nodeVersion?: string, preCommitHookPresent?: boolean }} [options] */
function collectUpdateRecommendations(repositoryRoot, { nodeVersion = process.versions.node, preCommitHookPresent } = {}) {
  const recommendations = [];
  if (Number.parseInt(nodeVersion, 10) < 22) {
    recommendations.push(`Node ${nodeVersion} abaixo do requisito >=22: atualize o Node antes de usar o Aegis.`);
  }
  const configPath = resolve(repositoryRoot, '.harness/config/project.json');
  if (!existsSync(configPath) || hasVendoredHarness(repositoryRoot)) return recommendations;
  const cfg = readJsonSafe(configPath, repositoryRoot);
  if (!cfg || !Array.isArray(cfg.sourceRoots) || cfg.sourceRoots.length === 0) {
    recommendations.push('.harness/config/project.json sem sourceRoots válido: revise a config ou rode `aegis init --force` (sobrescreve config e ARCHITECTURE.md).');
  }
  const agentsRec = agentsBlockRecommendation(repositoryRoot);
  if (agentsRec) recommendations.push(agentsRec);
  if (existsSync(resolve(repositoryRoot, '.git')) && !preCommitHookPresent) {
    recommendations.push('Git hook pre-commit ausente: rode `aegis init --yes --git-hook` para instalá-lo.');
  }
  return [...recommendations, ...adapterRecommendations(repositoryRoot)];
}

/**
 * Inspeciona deterministicamente o repositório (0 tokens) para gerar `.harness/config/project.json`
 * e um rascunho factual de `ARCHITECTURE.md` para confirmação humana.
 */
function initManifestWarnings(repositoryRoot, sourceRoots, manifest, packageManager) {
  const missingSourceRoots = sourceRoots.filter((r) => !existsSync(resolve(repositoryRoot, r)));
  return [
    ...(manifest.status === 'invalid'
      ? ['package.json inválido ou ilegível: detecção de stack/comandos degradada (manifesto não foi interpretado).']
      : []),
    // Init não cria a raiz: sem este aviso o primeiro doctor pós-init
    // reprova (DOCTOR_SOURCE_ROOTS_MISSING) sem o preview ter dito nada.
    ...(missingSourceRoots.length > 0
      ? [`Raiz(es) de produto ainda inexistente(s): ${missingSourceRoots.join(', ')} — crie a(s) pasta(s) ou ajuste sourceRoots; o init não a(s) cria.`]
      : []),
    ...packageManager.warnings,
  ];
}

function appendInitSignalWarnings(warnings, localFirst, docs) {
  if (localFirst.level === 'low') {
    warnings.push(`Sinal fraco de local-first (${localFirst.evidence.join(', ')}): não virou regra [hard]; confirme na pergunta de dados do init.`);
  }
  if (docs.files.includes('docs/ARCHITECTURE.md')) {
    warnings.push('docs/ARCHITECTURE.md existente foi lido como fonte de sinais; revise se o ARCHITECTURE.md da raiz deve apenas apontar para ele, sem duplicar regras.');
  }
}

function resolveInitAstLanguages(detected, ecosystems) {
  const ecosystemLanguages = [...(ecosystems.includes('node') ? ['typescript'] : []), ...(ecosystems.includes('python') ? ['python'] : [])];
  if (!detected.length && ecosystemLanguages.length === 1) return ecosystemLanguages;
  return detected;
}

export function analyzeProjectForInit(repositoryRoot, options = {}) {
  const preCommitHookPresent = existsSync(resolve(repositoryRoot, '.git/hooks/pre-commit'));
  const { explicitProjectRoot, answers, force, explicitIde, env, nodeVersion } = options;
  const intentRules = intentRulesFromAnswers(answers);
  const projectRoot = detectProjectRoot(repositoryRoot, explicitProjectRoot);
  const projectDir = projectRoot ? resolve(repositoryRoot, projectRoot) : repositoryRoot;
  const ecosystems = detectEcosystems(projectDir);
  const sourceRoots = detectInitSourceRoots(repositoryRoot, projectRoot, ecosystems);
  const manifest = readPackageManifest(projectDir, repositoryRoot);
  const pkg = manifest.pkg;
  const packageManager = detectPackageManager(projectDir, pkg);
  const warnings = initManifestWarnings(repositoryRoot, sourceRoots, manifest, packageManager);

  const { pyMeta, typecheckCommand, lintCommand, lintWarning, testCommand } = detectInitCommands({
    projectDir, projectRoot, pkg, ecosystems, repositoryRoot, packageManager,
  });
  if (lintWarning) warnings.push(lintWarning);
  const protectedPaths = detectProtectedPaths(projectDir, projectRoot, repositoryRoot);
  const extraChecks = detectExtraChecks(pkg, projectDir);
  const signals = scanCodeSignals(repositoryRoot, sourceRoots);
  const docs = scanArchitectureDocs(repositoryRoot, projectDir);
  const localFirst = localFirstConfidence(signals, docs);
  const strictTs = hasStrictTsConfig(repositoryRoot, projectDir);
  appendInitSignalWarnings(warnings, localFirst, docs);
  const astLanguages = resolveInitAstLanguages(signals.astLanguages, ecosystems);
  const projectConfig = buildInitProjectConfig({
    projectRoot, sourceRoots, protectedPaths, typecheckCommand, lintCommand, testCommand, extraChecks, astLanguages,
  });

  const architectureMarkdown = buildArchitectureDraft({
    projectName: pkg?.name || pyMeta.name || basename(projectDir),
    sourceRoots, pkg, pyMeta, ecosystems, extraChecks, intentRules,
    signals, docs, localFirst, strictTs,
    dataAnswer: answers?.data,
    hasPythonTypecheck: pyMeta.hasMypy || pyMeta.hasPyright,
  });

  const detectedIde = detectIde(repositoryRoot, { explicitIde, env });
  return {
    projectRoot, sourceRoots, astLanguages, projectConfig, architectureMarkdown,
    packageManager, manifestStatus: manifest.status, warnings,
    questions: initQuestionsFor(repositoryRoot, force, localFirst),
    architectureSignals: { localFirst, docs: docs.files },
    ide: detectedIde,
    hostProfile: probeHostCapabilities({ repositoryRoot, ide: detectedIde, env }),
    updateRecommendations: collectUpdateRecommendations(repositoryRoot, { nodeVersion, preCommitHookPresent }),
  };
}

async function writeSingleInitArtifact(repositoryRoot, rel, content, force) {
  const abs = resolve(repositoryRoot, rel);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) {
    throw new Error(`unsafe_init_symlink:${rel}`);
  }
  if (existsSync(checked.canonicalPath) && !force) {
    return false;
  }
  await writeFileAtomicSafe(abs, content, { repositoryRoot, unsafeError: `unsafe_init_symlink:${rel}` });
  return true;
}

// Bootstrap mínimo (Fase 3 caixa-preta): o envelope observe/act ensina o fluxo
// por estado; aqui só como entrar e a regra de não ler internos do Aegis.
const agentsBlock = [
  '<!-- aegis:begin -->',
  AGENTS_DRAFT_MARKER,
  '## Aegis',
  '- Não trivial: `npx @farifran/aegis "<demanda>"`; depois siga só a `action` de `npx @farifran/aegis observe` via `act` — não leia internos do Aegis. Shell: `echo \'{"action":"<id>","revision":"<rev>","payload":{}}\' | npx @farifran/aegis act`. Trivial: teste focal + `npx @farifran/aegis check --allow <arquivos>`.',
  '<!-- aegis:end -->',
  '',
].join('\n');

// Append fail-closed: arquivo existente ilegível/grande/não-UTF8 nunca é
// tratado como vazio (isso sobrescreveria AGENTS.md/.gitignore do usuário).
function planAppendInitArtifact(repositoryRoot, rel, addition, marker) {
  const abs = resolve(repositoryRoot, rel);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) throw new Error(`unsafe_init_symlink:${rel}`);
  const read = readSafeUtf8Text(abs, { repositoryRoot });
  if (read.status === 'MISSING') return { rel, nextText: addition };
  if (read.status !== 'OK' || read.text === null) {
    throw new Error(`init_append_unreadable:${rel}:${read.status}`);
  }
  const current = read.text;
  if (!addition || (marker && current.includes(marker))) return { rel, nextText: null };
  const sep = current && !current.endsWith('\n') ? '\n' : '';
  return { rel, nextText: `${current}${sep}${current ? '\n' : ''}${addition}` };
}

async function applyAppendPlan(repositoryRoot, plan) {
  if (plan.nextText === null) return false;
  await writeFileAtomicSafe(resolve(repositoryRoot, plan.rel), plan.nextText, {
    repositoryRoot, unsafeError: `unsafe_init_symlink:${plan.rel}`,
  });
  return true;
}

function parseAdapterJson(text, rel) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`init_adapter_config_invalid:${rel}:INVALID_JSON`);
  }
  if (!isPlainConfigObject(parsed)) throw new Error(`init_adapter_config_invalid:${rel}:NOT_OBJECT`);
  return parsed;
}

function isAegisHookEntry(entry) {
  return JSON.stringify(entry ?? null).includes(hookShimCommand);
}

function pruneObsoleteAegisHooks(existingHooks, generatedEvents, rel) {
  /** @type {Record<string, unknown>} */
  const next = {};
  for (const [event, currentEntries] of Object.entries(existingHooks)) {
    if (generatedEvents.has(event)) {
      next[event] = currentEntries;
      continue;
    }
    if (!Array.isArray(currentEntries)) throw new Error(`init_adapter_config_invalid:${rel}:hooks.${event}`);
    const kept = currentEntries.filter((entry) => !isAegisHookEntry(entry));
    if (kept.length === currentEntries.length || kept.length > 0) next[event] = kept;
  }
  return next;
}

// Mescla hooks gerados preservando chaves/eventos/entradas do usuário:
// só entradas que chamam o shim do Aegis são substituídas ou removidas.
function mergeHooksAdapterConfig(existing, generated, rel) {
  const merged = { ...existing };
  if (merged.version === undefined && generated.version !== undefined) merged.version = generated.version;
  const existingHooks = merged.hooks ?? {};
  if (!isPlainConfigObject(existingHooks)) throw new Error(`init_adapter_config_invalid:${rel}:hooks`);
  const generatedHooks = generated.hooks ?? {};
  const hooks = pruneObsoleteAegisHooks(existingHooks, new Set(Object.keys(generatedHooks)), rel);
  for (const [event, generatedEntries] of Object.entries(generatedHooks)) {
    const currentEntries = hooks[event] ?? [];
    if (!Array.isArray(currentEntries)) throw new Error(`init_adapter_config_invalid:${rel}:hooks.${event}`);
    hooks[event] = [...currentEntries.filter((entry) => !isAegisHookEntry(entry)), ...generatedEntries];
  }
  merged.hooks = hooks;
  return merged;
}

function mergeAdapterConfig(rel, existingText, generatedText) {
  const existing = parseAdapterJson(existingText, rel);
  const generated = parseAdapterJson(generatedText, rel);
  if (rel === '.agents/hooks.json') {
    return `${JSON.stringify({ ...existing, 'aegis-integrity-gate': generated['aegis-integrity-gate'] }, null, 2)}\n`;
  }
  return `${JSON.stringify(mergeHooksAdapterConfig(existing, generated, rel), null, 2)}\n`;
}

const mergeableAdapterConfigs = new Set(['.claude/settings.json', '.cursor/hooks.json', '.agents/hooks.json']);

// --force estreito: só project.json/ARCHITECTURE.md são sobrescritos direto.
// Adaptador existente é mesclado (JSON) ou substituído com backup (shim);
// ilegível/inválido aborta antes de qualquer escrita do init.
function planAdapterArtifact(repositoryRoot, { rel, content }, force) {
  const abs = resolve(repositoryRoot, rel);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) throw new Error(`unsafe_init_symlink:${rel}`);
  const read = readSafeUtf8Text(abs, { repositoryRoot });
  if (read.status === 'MISSING') return { rel, nextText: content, backupText: null };
  if (read.status !== 'OK' || read.text === null) {
    throw new Error(`init_adapter_config_invalid:${rel}:${read.status}`);
  }
  if (read.text === content || !force) return { rel, nextText: null, backupText: null };
  const nextText = mergeableAdapterConfigs.has(rel)
    ? mergeAdapterConfig(rel, read.text, content)
    : content;
  if (nextText === read.text) return { rel, nextText: null, backupText: null };
  return { rel, nextText, backupText: read.text };
}

async function applyAdapterPlan(repositoryRoot, plan, backups) {
  if (plan.nextText === null) return false;
  if (plan.backupText !== null) {
    let suffix = 1;
    let backupRel = `${plan.rel}.bak-aegis-${suffix}`;
    while (existsSync(resolve(repositoryRoot, backupRel))) {
      suffix += 1;
      backupRel = `${plan.rel}.bak-aegis-${suffix}`;
    }
    await writeFileAtomicSafe(resolve(repositoryRoot, backupRel), plan.backupText, {
      repositoryRoot, unsafeError: `unsafe_init_symlink:${backupRel}`,
    });
    backups.push(backupRel);
  }
  await writeFileAtomicSafe(resolve(repositoryRoot, plan.rel), plan.nextText, {
    repositoryRoot, unsafeError: `unsafe_init_symlink:${plan.rel}`,
  });
  return true;
}

async function writeGitHook(repositoryRoot) {
  const rel = '.git/hooks/pre-commit';
  const gitPath = resolve(repositoryRoot, '.git');
  let gitStat;
  try {
    gitStat = lstatSync(gitPath);
  } catch {
    return false;
  }
  if (gitStat.isSymbolicLink()) throw new Error(`unsafe_init_symlink:${rel}`);
  if (!gitStat.isDirectory()) return false;
  const abs = resolve(repositoryRoot, rel);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) throw new Error(`unsafe_init_symlink:${rel}`);
  if (existsSync(checked.canonicalPath)) return false;
  mkdirSync(resolve(repositoryRoot, '.git/hooks'), { recursive: true });
  const preCommitScript = [
    '#!/bin/sh',
    'if [ -f .harness/runtime/contract.json ]; then',
    '  exec npx @farifran/aegis pre-commit',
    'fi',
    '',
  ].join('\n');
  await writeFileAtomicSafe(abs, preCommitScript, {
    repositoryRoot,
    unsafeError: `unsafe_init_symlink:${rel}`,
  });
  chmodSync(abs, 0o755);
  return true;
}

// .gitignore nasce completo p/ o doctor: em projeto Node, sem
// 'node_modules' (sem barra) o init criava o warn que o doctor cobra.
// Só linhas ausentes entram (sem duplicar); ilegível cai no preflight
// de planAppendInitArtifact, que aborta fail-closed.
function gitignoreAdditionFor(repositoryRoot, plan) {
  const lines = new Set(
    readTextSafe(resolve(repositoryRoot, '.gitignore'), repositoryRoot)
      .split(/\r?\n/u).map((line) => line.trim()),
  );
  // Camada 3 sempre ignorada; camada 1 (node_modules) em projeto Node.
  const wanted = [...MACHINE_LOCAL_GITIGNORE_LINES];
  if (plan.manifestStatus && plan.manifestStatus !== 'missing') wanted.push('node_modules');
  return wanted
    .filter((line) => !lines.has(line) && !lines.has(line.replace(/\/$/u, '')))
    .map((line) => `${line}\n`).join('');
}

// Intimidade desta máquina (camada 3): host detectado fica só em
// .harness/local.json (ignorado pelo .gitignore), sem caminho local, sem
// valor de env/chave — só nome do host, candidatos e tipo de evidência.
// Ao clonar em outra casa o arquivo não vem junto; o init redetecta lá.
function planLocalHostArtifact(repositoryRoot, plan) {
  const abs = resolve(repositoryRoot, LOCAL_HOST_REL);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) throw new Error(`unsafe_init_symlink:${LOCAL_HOST_REL}`);
  const read = readSafeUtf8Text(abs, { repositoryRoot });
  if (read.status !== 'MISSING' && read.status !== 'OK') {
    throw new Error(`init_local_host_unreadable:${read.status}`);
  }
  const ide = plan.ide ?? {};
  const content = `${JSON.stringify({
    schema: 'aegis.local-host.v1',
    host: ide.name ?? null,
    candidates: ide.candidates ?? (ide.name ? [ide.name] : []),
    ambiguous: ide.ambiguous === true,
    evidence: ide.evidence ?? [],
    hostProfile: plan.hostProfile ?? probeHostCapabilities({ repositoryRoot, ide }),
  }, null, 2)}\n`;
  return { rel: LOCAL_HOST_REL, nextText: read.text === content ? null : content };
}

async function applyLocalHostPlan(repositoryRoot, plan) {
  if (plan.nextText === null) return false;
  await writeFileAtomicSafe(resolve(repositoryRoot, plan.rel), plan.nextText, {
    repositoryRoot, unsafeError: `unsafe_init_symlink:${plan.rel}`,
  });
  return true;
}

export async function writeInitArtifacts(repositoryRoot, plan, { force = false, gitHook = false } = {}) {
  const coreTargets = [
    { rel: '.harness/config/project.json', content: `${JSON.stringify(plan.projectConfig, null, 2)}\n` },
    { rel: 'ARCHITECTURE.md', content: plan.architectureMarkdown },
  ];
  // Preflight completo (adaptadores + appends) antes de escrever qualquer
  // artefato: config inválida/ilegível não deixa init parcial.
  const adapterPlans = adapterFilesFor(plan.ide?.adapter ?? null)
    .map((file) => planAdapterArtifact(repositoryRoot, file, force));
  const gitignoreAddition = gitignoreAdditionFor(repositoryRoot, plan);
  const appendPlans = [
    ['AGENTS.md', agentsBlock, '<!-- aegis:begin -->'],
    ['.gitignore', gitignoreAddition, null],
  ].map(([rel, addition, marker]) => planAppendInitArtifact(repositoryRoot, rel, addition, marker));
  const localHostPlan = planLocalHostArtifact(repositoryRoot, plan);

  const created = [];
  const skipped = [];
  const backups = [];

  const record = (rel, written) => (written ? created : skipped).push(rel);
  for (const { rel, content } of coreTargets) {
    record(rel, await writeSingleInitArtifact(repositoryRoot, rel, content, force));
  }
  for (const adapterPlan of adapterPlans) {
    record(adapterPlan.rel, await applyAdapterPlan(repositoryRoot, adapterPlan, backups));
  }
  for (const appendPlan of appendPlans) {
    record(appendPlan.rel, await applyAppendPlan(repositoryRoot, appendPlan));
  }
  if (gitHook) {
    const written = await writeGitHook(repositoryRoot);
    if (written) created.push('.git/hooks/pre-commit');
    else skipped.push('.git/hooks/pre-commit');
  }
  // Fora de created/skipped de propósito: arquivo local nunca entra em
  // lista de commit; quem chama o expõe como localOnly.
  await applyLocalHostPlan(repositoryRoot, localHostPlan);
  return { created, skipped, backups, localOnly: [LOCAL_HOST_REL] };
}
