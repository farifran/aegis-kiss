import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import process from 'node:process';
import { loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { executableCodeExtensionPattern, probeAstAdapters } from './ast_adapters.mjs';
import { readSafeJson, readSafeUtf8Text, resolveSafePathInRoot, writeFileAtomicSafe } from './safe_fs.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';
import {
  discoverWorkspace,
  isProductTestPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
} from './workspace_observer.mjs';

const knownFrameworks = ['react', 'next', 'vue', 'nuxt', 'svelte', '@angular/core', 'solid-js', 'express', 'fastify', 'hono', '@nestjs/core'];
const knownPythonFrameworks = ['fastapi', 'django', 'flask', 'starlette', 'litestar', 'pydantic', 'sqlalchemy', 'typer', 'click', 'celery', 'tornado', 'aiohttp'];
const pythonManifestFiles = ['pyproject.toml', 'pytest.ini', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'uv.lock', 'poetry.lock'];
const forbiddenInitRoots = new Set(['.', '..', '.git', '.github', '.harness', 'scripts', 'node_modules', '.venv', 'venv', '__pycache__', 'target']);
const jsTsExtRe = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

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

function readPyprojectMetadata(projectDir, repositoryRoot = projectDir) {
  const toml = readTextSafe(resolve(projectDir, 'pyproject.toml'), repositoryRoot);
  const reqs = readTextSafe(resolve(projectDir, 'requirements.txt'), repositoryRoot);
  const combined = `${toml}\n${reqs}`;
  return {
    name: extractPyprojectName(toml),
    frameworks: knownPythonFrameworks.filter((fw) => new RegExp(`\\b${fw}\\b`, 'iu').test(combined)),
    hasRuff: /^\[tool\.ruff\b/mu.test(toml) || /\bruff\b/iu.test(combined)
      || existsSync(resolve(projectDir, 'ruff.toml')) || existsSync(resolve(projectDir, '.ruff.toml')),
    hasMypy: /^\[tool\.mypy\b/mu.test(toml) || /\bmypy\b/iu.test(combined)
      || existsSync(resolve(projectDir, 'mypy.ini')) || existsSync(resolve(projectDir, '.mypy.ini')),
    hasPyright: /^\[tool\.pyright\b/mu.test(toml) || /\bpyright\b/iu.test(combined)
      || existsSync(resolve(projectDir, 'pyrightconfig.json')),
    hasPytest: /^\[tool\.pytest\b/mu.test(toml) || /\bpytest\b/iu.test(combined)
      || existsSync(resolve(projectDir, 'pytest.ini')),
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
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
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

function evaluateHardRuleCoverage(rule, ctx) {
  const mechanisms = rule.forbid?.length ? ['verify-contract[forbid]'] : [];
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

  const unique = [...new Set(mechanisms)];
  return { id: rule.id, status: classifyHardRuleStatus(unique, text), mechanisms: unique };
}

function collectEnvironmentMessages({ gitRepo, hasNode, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner }) {
  const warnings = [];
  const notes = [];
  if (!gitRepo) warnings.push('Repositório git ausente: ./aegis check sem --skip-diff falhará fechado.');
  if (hasNode && !nodeModulesPresent) warnings.push('node_modules ausente: instale as dependências antes de rodar ./aegis check.');
  if (missingRoots.length) warnings.push(`Raiz(es) de produto ausente(s): ${missingRoots.join(', ')}`);
  if (!hasArch) warnings.push('ARCHITECTURE.md ausente: rode ./aegis init ou crie ARCHITECTURE.md.');
  if (lintMode === 'disabled') warnings.push('lintCommand=null: lint e eslint_diff desabilitados.');
  if (lintMode === 'delegated+diff') notes.push('lintCommand customizado ativo: linter do projeto roda no todo e eslint_diff aplica regras universais nas linhas adicionadas.');
  if (lintMode === 'delegated') notes.push('lintCommand customizado ativo: linter delegado do projeto será executado no ./aegis check.');
  if (testRunner === 'custom_without_report') warnings.push('testCommand customizado sem testReportFile: ./aegis check usará fallback AST para validar AC-*.');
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

/**
 * Diagnóstico determinístico de pré-voo para `./aegis status`.
 * @param {string} repositoryRoot
 * @param {{ gitTimeoutMs?: number }} [options]
 */
export function inspectHarnessDiagnostics(repositoryRoot, { gitTimeoutMs = defaultGitTimeoutMs } = {}) {
  const cfg = loadProjectConfig(repositoryRoot);
  const projectDir = cfg.projectRoot ? resolve(repositoryRoot, cfg.projectRoot) : repositoryRoot;
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const missingRoots = sourceRoots.filter((r) => !existsSync(resolve(repositoryRoot, r)));
  const pkg = readJsonSafe(resolve(projectDir, 'package.json'), repositoryRoot);
  const ecosystems = detectEcosystems(projectDir);
  const hasNode = ecosystems.includes('node');

  const lintMode = resolveLintMode(cfg.lintCommand, ecosystems);
  const hasTsconfig = existsSync(resolve(projectDir, 'tsconfig.json')) || existsSync(resolve(projectDir, 'tsconfig.app.json'));
  const typecheckReady = cfg.typecheckCommand !== null && (Array.isArray(cfg.typecheckCommand) || hasTsconfig);
  const testRunner = detectTestRunner(cfg, pkg, ecosystems);
  const extraChecks = cfg.extraChecks.map((c) => c.name);
  const nodeModulesPresent = existsSync(resolve(projectDir, 'node_modules')) || existsSync(resolve(repositoryRoot, 'node_modules'));
  const gitRepo = isGitWorkTree(repositoryRoot, gitTimeoutMs);
  const hasArch = existsSync(resolve(repositoryRoot, 'ARCHITECTURE.md'));

  const { hardRules, archWarning } = loadDiagnosticsHardRules(repositoryRoot, { lintMode, typecheckReady, extraChecks });

  const { warnings, notes } = collectEnvironmentMessages({
    gitRepo, hasNode, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner,
  });
  if (archWarning) warnings.push(archWarning);
  appendHardRuleMessages(hardRules, warnings, notes);

  const astAdapters = probeAstAdapters({ astAdapters: cfg.astAdapters });

  return {
    projectRoot: cfg.projectRoot,
    ecosystems,
    sourceRoots,
    gitRepo,
    nodeModulesPresent,
    typecheckReady,
    lintMode,
    testRunner,
    astAdapters,
    hardRules,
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
    for (const entry of readdirSync(absBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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
  if (rootPkg && rootPkg.name !== 'aegis-harness') return null;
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
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'vercel.json',
    'eslint.config.mjs', 'eslint.config.js', 'vitest.config.ts', 'vitest.config.js',
    'vitest.setup.ts', 'jest.config.js', 'jest.config.ts',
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
  const root = sourceRoots.find((r) => filePath.startsWith(`${r}/`)) ?? '';
  const parts = filePath.slice(root ? root.length + 1 : 0).split('/');
  if (parts.length > 1 && ['services', 'lib', 'domain', 'core', 'api'].includes(parts[0])) {
    modules.add(parts.length > 2 ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/${parts[1]}`);
  }
}

function scanCodeFileContent(repositoryRoot, filePath, signals) {
  const readRes = readSafeUtf8Text(resolve(repositoryRoot, filePath), { repositoryRoot });
  if (readRes.status !== 'OK' || readRes.text === null) return;
  const { text } = readRes;
  if (/\.(?:innerHTML|insertAdjacentHTML)\b|createContextualFragment|DOMPurify/u.test(text)) signals.hasDomSink = true;
  if (/Date\.now\(\)|new Date\(/u.test(text)) signals.hasDateCalls = true;
  if (basename(filePath) === 'sw.js' && text.includes('__WB_MANIFEST')) signals.hasSw = true;
}

function scanCodeSignals(repositoryRoot, sourceRoots) {
  const signals = { hasTs: false, hasDomSink: false, hasDateCalls: false, hasLocales: false, hasSw: false, modules: new Set() };
  const discovery = discoverWorkspace(repositoryRoot, { sourceRoots, skipSkeleton: true });
  for (const file of discovery.files) {
    if (file.kind !== 'UTF8_TEXT') continue;
    if (/\/locales\/[^/]+\.json$/u.test(file.path)) signals.hasLocales = true;
    if (!executableCodeExtensionPattern.test(file.path) || isProductTestPath(file.path)) continue;
    if (/\.(?:ts|tsx|mts|cts)$/u.test(file.path)) signals.hasTs = true;
    recordModuleSignal(file.path, sourceRoots, signals.modules);
    if (jsTsExtRe.test(file.path)) scanCodeFileContent(repositoryRoot, file.path, signals);
  }
  return signals;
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

function collectDetectedArchitectureRules({ signals, deps, extraChecks, mods, hasPythonTypecheck }) {
  const out = [];
  if (signals.hasDomSink || 'dompurify' in deps) {
    out.push('- `NO-UNSAFE-HTML` [hard] [forbid: innerHTML, insertAdjacentHTML, createContextualFragment]: Proibido em sinks DOM de usuário/IA; usar sanitização explícita + `replaceChildren` ou `textContent`.');
  }
  if (signals.hasDateCalls) {
    out.push('- `DETERMINISTIC-TIME` [hard] [forbid: Date.now(), new Date()]: Lógica pura de domínio recebe timestamp/data por parâmetro explícito.');
  }
  if (signals.hasTs) {
    out.push('- `STRICT-TYPES` [hard]: Tipagem estrita, sem `any` novo nem `catch` vazio; falhas e conflitos sempre explícitos.');
  } else if (hasPythonTypecheck) {
    out.push('- `STRICT-TYPES` [hard]: Manter tipagem estática Python válida sob typecheck, sem `# type: ignore` cego.');
  }
  if (signals.hasLocales || signals.hasSw || extraChecks.length) {
    out.push('- `GUARDRAILS-AND-PARITY` [hard]: Preservar paridade de locales, manifestos offline/SW e guardrails ativos sem desabilitá-los.');
  }
  if (mods.length) {
    out.push(`- \`PARSIMONY\` [default]: Reusar módulos existentes (${mods.join(', ')}) antes de criar novos.`);
  }
  return out;
}

function buildArchitectureDraft({ projectName, sourceRoots, pkg, pyMeta, ecosystems, signals, extraChecks, hasPythonTypecheck }) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const frameworks = [...new Set([
    ...knownFrameworks.filter((d) => d in deps),
    ...(pyMeta?.frameworks ?? []),
  ])];
  const rootLabel = sourceRoots.map((r) => `${r}/`).join(', ');
  const mods = [...signals.modules]
    .sort((a, b) => Number(b.startsWith('services/')) - Number(a.startsWith('services/')) || a.localeCompare(b))
    .slice(0, 4);

  const rules = [
    `- \`PRODUCT-BOUNDARY\` [hard]: Alterar apenas produto/testes em ${rootLabel}; nunca editar arquivos protegidos ou o harness sem exceção humana.`,
    buildStackRule(frameworks, signals.hasTs, ecosystems),
    ...collectDetectedArchitectureRules({ signals, deps, extraChecks, mods, hasPythonTypecheck }),
  ];

  return [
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

function detectInitLintCommand(projectDir, projectRoot, pyMeta) {
  const eslintCandidates = projectRoot
    ? ['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', '.eslintrc.json', '.eslintrc.js']
    : ['eslint.config.mjs', '.eslintrc.json', '.eslintrc.js'];
  const projectEslint = eslintCandidates.find((n) => existsSync(resolve(projectDir, n))) ?? null;
  if (projectEslint) return ['npx', 'eslint', '--config', projectEslint, '.'];
  if (pyMeta.hasRuff) return ['ruff', 'check', '.'];
  return undefined;
}

function detectPythonTestCommand(projectDir) {
  if (existsSync(resolve(projectDir, 'uv.lock'))) return ['uv', 'run', 'pytest'];
  if (existsSync(resolve(projectDir, 'poetry.lock'))) return ['poetry', 'run', 'pytest'];
  return ['pytest'];
}

function detectInitTestCommand(projectDir, deps, ecosystems, pyMeta) {
  if (deps.vitest || existsSync(resolve(projectDir, 'vitest.config.ts')) || existsSync(resolve(projectDir, 'vitest.config.js'))) {
    return ['npx', 'vitest', 'run', '--reporter=dot', '--silent'];
  }
  if (deps.jest || existsSync(resolve(projectDir, 'jest.config.js')) || existsSync(resolve(projectDir, 'jest.config.ts'))) {
    return ['npx', 'jest'];
  }
  if (ecosystems.includes('python') && (pyMeta.hasPytest || existsSync(resolve(projectDir, 'tests')))) {
    return detectPythonTestCommand(projectDir);
  }
  return undefined;
}

function detectInitTypecheckCommand(pkg, pyMeta) {
  if (pkg?.scripts?.typecheck) return ['npm', 'run', 'typecheck'];
  if (pyMeta.hasMypy) return ['mypy', '.'];
  if (pyMeta.hasPyright) return ['pyright'];
  return undefined;
}

function findPythonPackageDirs(repositoryRoot) {
  const out = [];
  for (const entry of readdirSync(repositoryRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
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

function buildInitProjectConfig({ projectRoot, sourceRoots, protectedPaths, typecheckCommand, lintCommand, testCommand, extraChecks }) {
  const cfg = projectRoot ? { projectRoot, sourceRoots } : { sourceRoots };
  if (protectedPaths.length) cfg.protectedPaths = protectedPaths;
  if (typecheckCommand) cfg.typecheckCommand = typecheckCommand;
  if (lintCommand) cfg.lintCommand = lintCommand;
  if (testCommand) cfg.testCommand = testCommand;
  if (extraChecks.length) cfg.extraChecks = extraChecks;
  return cfg;
}

function readPackageDeps(pkg) {
  return { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
}

function detectInitCommands({ projectDir, projectRoot, pkg, ecosystems, repositoryRoot }) {
  const deps = readPackageDeps(pkg);
  const pyMeta = readPyprojectMetadata(projectDir, repositoryRoot);
  return {
    pyMeta,
    typecheckCommand: detectInitTypecheckCommand(pkg, pyMeta),
    lintCommand: detectInitLintCommand(projectDir, projectRoot, pyMeta),
    testCommand: detectInitTestCommand(projectDir, deps, ecosystems, pyMeta),
  };
}

/**
 * Inspeciona deterministicamente o repositório (0 tokens) para gerar `.harness/config/project.json`
 * e um rascunho factual de `ARCHITECTURE.md` para confirmação humana.
 */
export function analyzeProjectForInit(repositoryRoot, { explicitProjectRoot = null } = {}) {
  const projectRoot = detectProjectRoot(repositoryRoot, explicitProjectRoot);
  const projectDir = projectRoot ? resolve(repositoryRoot, projectRoot) : repositoryRoot;
  const ecosystems = detectEcosystems(projectDir);
  const sourceRoots = detectInitSourceRoots(repositoryRoot, projectRoot, ecosystems);
  const pkg = readJsonSafe(resolve(projectDir, 'package.json'), repositoryRoot);

  const { pyMeta, typecheckCommand, lintCommand, testCommand } = detectInitCommands({
    projectDir, projectRoot, pkg, ecosystems, repositoryRoot,
  });
  const protectedPaths = detectProtectedPaths(projectDir, projectRoot, repositoryRoot);
  const extraChecks = detectExtraChecks(pkg, projectDir);
  const projectConfig = buildInitProjectConfig({
    projectRoot, sourceRoots, protectedPaths, typecheckCommand, lintCommand, testCommand, extraChecks,
  });

  const signals = scanCodeSignals(repositoryRoot, sourceRoots);
  const architectureMarkdown = buildArchitectureDraft({
    projectName: pkg?.name || pyMeta.name || basename(projectDir),
    sourceRoots,
    pkg,
    pyMeta,
    ecosystems,
    signals,
    extraChecks,
    hasPythonTypecheck: pyMeta.hasMypy || pyMeta.hasPyright,
  });

  return { projectRoot, sourceRoots, projectConfig, architectureMarkdown };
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

const agentsBlock = [
  '<!-- aegis:begin -->',
  '## Aegis',
  '- Não trivial: `npx @farifran/aegis "<demanda>"`, contrato em `.harness/runtime/contract.md`, revisão proporcional ao risco, `npx @farifran/aegis verify-contract --dry-run && npx @farifran/aegis record-review PASS` e selo humano antes de implementar.',
  '- Trivial e bem especificada: teste focal e `npx @farifran/aegis check --allow <arquivos>`.',
  '- Fechar: `git add -- <autorizados> && npx @farifran/aegis check && npx @farifran/aegis verify-staged`.',
  '<!-- aegis:end -->',
  '',
].join('\n');

async function appendInitArtifact(repositoryRoot, rel, addition, marker) {
  const abs = resolve(repositoryRoot, rel);
  const checked = resolveSafePathInRoot(abs, repositoryRoot);
  if (!checked.ok || !checked.canonicalPath) throw new Error(`unsafe_init_symlink:${rel}`);
  const current = existsSync(checked.canonicalPath) ? readTextSafe(abs, repositoryRoot) : '';
  if (current.includes(marker)) return false;
  const sep = current && !current.endsWith('\n') ? '\n' : '';
  await writeFileAtomicSafe(abs, `${current}${sep}${current ? '\n' : ''}${addition}`, {
    repositoryRoot, unsafeError: `unsafe_init_symlink:${rel}`,
  });
  return true;
}

async function writeGitHook(repositoryRoot) {
  const rel = '.git/hooks/pre-commit';
  const abs = resolve(repositoryRoot, rel);
  if (!existsSync(resolve(repositoryRoot, '.git')) || existsSync(abs)) return false;
  mkdirSync(resolve(repositoryRoot, '.git/hooks'), { recursive: true });
  await writeFileAtomicSafe(abs, '#!/bin/sh\nexec npx @farifran/aegis verify-staged\n', { repositoryRoot });
  chmodSync(abs, 0o755);
  return true;
}

export async function writeInitArtifacts(repositoryRoot, plan, { force = false, gitHook = false } = {}) {
  const targets = [
    { rel: '.harness/config/project.json', content: `${JSON.stringify(plan.projectConfig, null, 2)}\n` },
    { rel: 'ARCHITECTURE.md', content: plan.architectureMarkdown },
  ];
  const created = [];
  const skipped = [];

  for (const { rel, content } of targets) {
    const written = await writeSingleInitArtifact(repositoryRoot, rel, content, force);
    if (written) created.push(rel);
    else skipped.push(rel);
  }
  for (const [rel, addition, marker] of [
    ['AGENTS.md', agentsBlock, '<!-- aegis:begin -->'],
    ['.gitignore', '.harness/runtime/\n', '.harness/runtime/'],
  ]) {
    const written = await appendInitArtifact(repositoryRoot, rel, addition, marker);
    if (written) created.push(rel);
    else skipped.push(rel);
  }
  if (gitHook) {
    const written = await writeGitHook(repositoryRoot);
    if (written) created.push('.git/hooks/pre-commit');
    else skipped.push('.git/hooks/pre-commit');
  }
  return { created, skipped };
}
