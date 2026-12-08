import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import process from 'node:process';
import { loadArchitectureRules } from './architecture_rules.mjs';
import { resolveReviewApiKey } from './contract_reviewer.mjs';
import {
  discoverWorkspace,
  isProductTestPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  writeFileAtomic,
} from './workspace_observer.mjs';

const knownFrameworks = ['react', 'next', 'vue', 'nuxt', 'svelte', '@angular/core', 'solid-js', 'express', 'fastify', 'hono', '@nestjs/core'];
const forbiddenInitRoots = new Set(['.', '..', '.git', '.github', '.harness', 'scripts', 'node_modules']);
const codeExtRe = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

function readJsonSafe(filePath) {
  try {
    return existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : null;
  } catch {
    return null;
  }
}

function isGitWorkTree(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'true';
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

function detectTestRunner(cfg, pkg) {
  if (cfg.testCommand === null) return 'disabled';
  if (Array.isArray(cfg.testCommand)) {
    const joined = cfg.testCommand.join(' ').toLowerCase();
    if (joined.includes('vitest')) return 'vitest';
    if (joined.includes('jest')) return 'jest';
    return cfg.testReportFile ? 'custom_with_report' : 'custom_without_report';
  }
  return detectTestRunnerFromDeps(pkg);
}

function resolveLintTag(lintMode) {
  if (lintMode === 'delegated+diff') return 'eslint_diff';
  if (lintMode === 'universal') return 'eslint';
  return null;
}

function resolveLintMode(lintCommand) {
  if (lintCommand === null) return 'disabled';
  return Array.isArray(lintCommand) ? 'delegated+diff' : 'universal';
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

function collectEnvironmentMessages({ gitRepo, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner }) {
  const warnings = [];
  const notes = [];
  if (!gitRepo) warnings.push('Repositório git ausente: ./aegis check sem --skip-diff falhará fechado.');
  if (!nodeModulesPresent) warnings.push('node_modules ausente: instale as dependências antes de rodar ./aegis check.');
  if (missingRoots.length) warnings.push(`Raiz(es) de produto ausente(s): ${missingRoots.join(', ')}`);
  if (!hasArch) warnings.push('ARCHITECTURE.md ausente: rode ./aegis init ou crie ARCHITECTURE.md.');
  if (lintMode === 'disabled') warnings.push('lintCommand=null: lint e eslint_diff desabilitados.');
  if (lintMode === 'delegated+diff') notes.push('lintCommand customizado ativo: linter do projeto roda no todo e eslint_diff aplica regras universais nas linhas adicionadas.');
  if (testRunner === 'custom_without_report') warnings.push('testCommand customizado sem testReportFile: ./aegis check usará fallback AST para validar AC-*.');
  return { warnings, notes };
}

function appendHardRuleMessages(hardRules, warnings, notes) {
  for (const hr of hardRules) {
    if (hr.status === 'uncovered') warnings.push(`Regra [hard] sem cobertura mecânica: ${hr.id} (adicione [forbid: ...] ou extraChecks).`);
    else if (hr.status === 'partial') notes.push(`Regra [hard] ${hr.id} tem cobertura parcial (revisão contratual/estática sem check runtime dedicado).`);
  }
}

function buildContractReviewStatus(repositoryRoot, reviewCfg) {
  if (!reviewCfg) return null;
  return {
    enabled: reviewCfg.enabled,
    model: reviewCfg.model,
    effort: reviewCfg.effort,
    apiKeyEnv: reviewCfg.apiKeyEnv,
    apiKeyPresent: Boolean(resolveReviewApiKey(repositoryRoot, process.env, reviewCfg.apiKeyEnv)),
    autoOnDryRun: reviewCfg.autoOnDryRun,
  };
}

/**
 * Diagnóstico determinístico de pré-voo para `./aegis status`.
 */
export function inspectHarnessDiagnostics(repositoryRoot) {
  const cfg = loadProjectConfig(repositoryRoot);
  const projectDir = cfg.projectRoot ? resolve(repositoryRoot, cfg.projectRoot) : repositoryRoot;
  const sourceRoots = resolveSourceRoots(repositoryRoot);
  const missingRoots = sourceRoots.filter((r) => !existsSync(resolve(repositoryRoot, r)));
  const pkg = readJsonSafe(resolve(projectDir, 'package.json'));

  const lintMode = resolveLintMode(cfg.lintCommand);
  const hasTsconfig = existsSync(resolve(projectDir, 'tsconfig.json')) || existsSync(resolve(projectDir, 'tsconfig.app.json'));
  const typecheckReady = cfg.typecheckCommand !== null && (Array.isArray(cfg.typecheckCommand) || hasTsconfig);
  const testRunner = detectTestRunner(cfg, pkg);
  const extraChecks = cfg.extraChecks.map((c) => c.name);
  const nodeModulesPresent = existsSync(resolve(projectDir, 'node_modules')) || existsSync(resolve(repositoryRoot, 'node_modules'));
  const gitRepo = isGitWorkTree(repositoryRoot);
  const hasArch = existsSync(resolve(repositoryRoot, 'ARCHITECTURE.md'));

  const hardRules = loadArchitectureRules(repositoryRoot)
    .filter((r) => r.level === 'hard')
    .map((rule) => evaluateHardRuleCoverage(rule, { lintMode, typecheckReady, extraChecks }));

  const { warnings, notes } = collectEnvironmentMessages({
    gitRepo, nodeModulesPresent, missingRoots, hasArch, lintMode, testRunner,
  });
  appendHardRuleMessages(hardRules, warnings, notes);

  const contractReview = buildContractReviewStatus(repositoryRoot, cfg.contractReview);
  if (contractReview?.enabled && !contractReview.apiKeyPresent) {
    notes.push(`contractReview habilitado (${contractReview.model}), mas ${contractReview.apiKeyEnv} não está definida no ambiente nem em .harness/local.env (revisão automática será pulada até configurar a chave).`);
  }

  return {
    projectRoot: cfg.projectRoot,
    sourceRoots,
    gitRepo,
    nodeModulesPresent,
    typecheckReady,
    lintMode,
    testRunner,
    contractReview,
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
    const absBase = resolve(repositoryRoot, base);
    if (!existsSync(absBase)) continue;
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
  const rootPkg = readJsonSafe(resolve(repositoryRoot, 'package.json'));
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

function detectProtectedPaths(projectDir, projectRoot) {
  const pfx = projectRoot ? `${projectRoot}/` : '';
  const files = [
    'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'vercel.json',
    'eslint.config.mjs', 'eslint.config.js', 'vitest.config.ts', 'vitest.config.js',
    'vitest.setup.ts', 'jest.config.js', 'jest.config.ts',
    'tsconfig.json', 'tsconfig.app.json', 'tsconfig.test.json', 'build.js',
  ].filter((f) => existsSync(resolve(projectDir, f))).map((f) => `${pfx}${f}`);
  const dirs = ['scripts', '.github']
    .filter((d) => existsSync(resolve(projectDir, d)))
    .map((d) => `${pfx}${d}/`);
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
  const text = readFileSync(resolve(repositoryRoot, filePath), 'utf8');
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
    if (!codeExtRe.test(file.path) || isProductTestPath(file.path)) continue;
    if (/\.(?:ts|tsx|mts|cts)$/u.test(file.path)) signals.hasTs = true;
    recordModuleSignal(file.path, sourceRoots, signals.modules);
    scanCodeFileContent(repositoryRoot, file.path, signals);
  }
  return signals;
}

function buildStackRule(frameworks, hasTs) {
  if (frameworks.length) {
    return `- \`STACK-RUNTIME\` [default]: Manter a stack atual (${frameworks.join(', ')}); novas dependências exigem aprovação humana.`;
  }
  return `- \`VANILLA-FIRST\` [default]: ${hasTs ? 'TypeScript' : 'JavaScript'} nativo sem frameworks UI externos; evitar novas dependências sem aprovação.`;
}

function collectDetectedArchitectureRules(signals, deps, extraChecks, mods) {
  const out = [];
  if (signals.hasDomSink || 'dompurify' in deps) {
    out.push('- `NO-UNSAFE-HTML` [hard] [forbid: innerHTML, insertAdjacentHTML, createContextualFragment]: Proibido em sinks DOM de usuário/IA; usar sanitização explícita + `replaceChildren` ou `textContent`.');
  }
  if (signals.hasDateCalls) {
    out.push('- `DETERMINISTIC-TIME` [hard] [forbid: Date.now(), new Date()]: Lógica pura de domínio recebe timestamp/data por parâmetro explícito.');
  }
  if (signals.hasTs) {
    out.push('- `STRICT-TYPES` [hard]: Tipagem estrita, sem `any` novo nem `catch` vazio; falhas e conflitos sempre explícitos.');
  }
  if (signals.hasLocales || signals.hasSw || extraChecks.length) {
    out.push('- `GUARDRAILS-AND-PARITY` [hard]: Preservar paridade de locales, manifestos offline/SW e guardrails ativos sem desabilitá-los.');
  }
  if (mods.length) {
    out.push(`- \`PARSIMONY\` [default]: Reusar módulos existentes (${mods.join(', ')}) antes de criar novos.`);
  }
  return out;
}

function buildArchitectureDraft({ projectName, sourceRoots, pkg, signals, extraChecks }) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const frameworks = knownFrameworks.filter((d) => d in deps);
  const rootLabel = sourceRoots.map((r) => `${r}/`).join(', ');
  const mods = [...signals.modules]
    .sort((a, b) => Number(b.startsWith('services/')) - Number(a.startsWith('services/')) || a.localeCompare(b))
    .slice(0, 4);

  const rules = [
    `- \`PRODUCT-BOUNDARY\` [hard]: Alterar apenas produto/testes em ${rootLabel}; nunca editar arquivos protegidos ou o harness sem exceção humana.`,
    buildStackRule(frameworks, signals.hasTs),
    ...collectDetectedArchitectureRules(signals, deps, extraChecks, mods),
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

function detectInitLintCommand(projectDir, projectRoot) {
  const eslintCandidates = projectRoot
    ? ['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', '.eslintrc.json', '.eslintrc.js']
    : ['eslint.config.mjs', '.eslintrc.json', '.eslintrc.js'];
  const projectEslint = eslintCandidates.find((n) => existsSync(resolve(projectDir, n))) ?? null;
  return projectEslint ? ['npx', 'eslint', '--config', projectEslint, '.'] : undefined;
}

function detectInitTestCommand(projectDir, deps) {
  if (deps.vitest || existsSync(resolve(projectDir, 'vitest.config.ts')) || existsSync(resolve(projectDir, 'vitest.config.js'))) {
    return ['npx', 'vitest', 'run', '--reporter=dot', '--silent'];
  }
  if (deps.jest || existsSync(resolve(projectDir, 'jest.config.js')) || existsSync(resolve(projectDir, 'jest.config.ts'))) {
    return ['npx', 'jest'];
  }
  return undefined;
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

function detectInitCommands(projectDir, projectRoot, pkg) {
  const deps = readPackageDeps(pkg);
  return {
    typecheckCommand: pkg?.scripts?.typecheck ? ['npm', 'run', 'typecheck'] : undefined,
    lintCommand: detectInitLintCommand(projectDir, projectRoot),
    testCommand: detectInitTestCommand(projectDir, deps),
  };
}

/**
 * Inspeciona deterministicamente o repositório (0 tokens) para gerar `.harness/config/project.json`
 * e um rascunho factual de `ARCHITECTURE.md` para confirmação humana.
 */
export function analyzeProjectForInit(repositoryRoot, { explicitProjectRoot = null } = {}) {
  const projectRoot = detectProjectRoot(repositoryRoot, explicitProjectRoot);
  const projectDir = projectRoot ? resolve(repositoryRoot, projectRoot) : repositoryRoot;
  const sourceRoots = projectRoot ? [projectRoot] : resolveSourceRoots(repositoryRoot);
  const pkg = readJsonSafe(resolve(projectDir, 'package.json'));

  const { typecheckCommand, lintCommand, testCommand } = detectInitCommands(projectDir, projectRoot, pkg);
  const protectedPaths = detectProtectedPaths(projectDir, projectRoot);
  const extraChecks = detectExtraChecks(pkg, projectDir);
  const projectConfig = buildInitProjectConfig({
    projectRoot, sourceRoots, protectedPaths, typecheckCommand, lintCommand, testCommand, extraChecks,
  });

  const signals = scanCodeSignals(repositoryRoot, sourceRoots);
  const architectureMarkdown = buildArchitectureDraft({
    projectName: pkg?.name || basename(projectDir),
    sourceRoots,
    pkg,
    signals,
    extraChecks,
  });

  return { projectRoot, sourceRoots, projectConfig, architectureMarkdown };
}

export async function writeInitArtifacts(repositoryRoot, plan, { force = false } = {}) {
  const targets = [
    { rel: '.harness/config/project.json', content: `${JSON.stringify(plan.projectConfig, null, 2)}\n` },
    { rel: 'ARCHITECTURE.md', content: plan.architectureMarkdown },
  ];
  const created = [];
  const skipped = [];

  for (const { rel, content } of targets) {
    const abs = resolve(repositoryRoot, rel);
    let stat = null;
    try { stat = lstatSync(abs); } catch { /* ausente */ }
    if (stat?.isSymbolicLink()) throw new Error(`unsafe_init_symlink:${rel}`);
    if (!stat || force) {
      await writeFileAtomic(abs, content);
      created.push(rel);
    } else {
      skipped.push(rel);
    }
  }
  return { created, skipped };
}
