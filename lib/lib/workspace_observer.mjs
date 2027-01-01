import { Buffer } from 'node:buffer';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { TextDecoder } from 'node:util';
import { analyzeFilesWithAstAdapters, isReservedJsTsExtension, normalizeAstLanguages } from './ast_adapters.mjs';
import { canonicalDigest, compareCodeUnits, sha256 } from './canonical_json.mjs';
import { DETECTOR_PRESET, isTrainingModel, isValidEnvName, validateDetectorBaseUrl } from './detector_preset.mjs';
import { defaultMaxSafeReadBytes, defaultMaxSkeletonReadBytes, readSafeJson } from './safe_fs.mjs';
import { buildWorkspaceSkeleton, computeSkeletonCacheKey } from './workspace_skeleton.mjs';

export const maxDemandBytes = 65_536;
export const maxIssueDemandBytes = 262_144;
const maxSingleFileBytes = 262_144;

const discoveryFileLimit = 1024;
const discoveryEntryLimit = 4096;
const discoveryByteLimit = 8_388_608;
const bidirectionalControlPattern = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
// Fonte única dos diretórios ignorados em varreduras; cada consumidor monta
// sua própria cópia em Set (mutação de um não vaza para os outros). O conjunto
// de escopo (scopeIgnoredTopSegments) é outro, menor, e fica separado.
export const ignoredDirectoryNames = Object.freeze([
  'node_modules', '.git', '.github', '.harness', '.opencode', '.agents', '.vite', 'dist', 'build', 'coverage', '.turbo', '.next',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);
const ignoredDirectories = new Set(ignoredDirectoryNames);
const ignoredFilenames = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
  'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum',
  'LICENSE', 'LICENSE.md', 'CHANGELOG', 'CHANGELOG.md', 'NOTICE',
]);
const nonCodeExtensions = new Set([
  '.md', '.mdx', '.rst', '.txt',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp4', '.webm', '.mp3', '.wav', '.ogg', '.pdf', '.map', '.zip', '.gz',
]);
const forbiddenSourceRoots = new Set([
  '..', '.git', '.github', '.harness', '.opencode', '.agents', 'scripts', 'node_modules',
]);
// Raiz '.' = repositório inteiro como produto (layout sem src/); estes topos nunca são produto.
const rootLayoutExcludedTopSegments = new Set(ignoredDirectoryNames);
const rootLayoutCodeExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|css|html)$/u;

const scopeIgnoredTopSegments = new Set([
  'node_modules', '.git', '.vite', 'dist', 'build', 'coverage', '.turbo', '.next',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);

export function isScopeIgnoredPath(relPath) {
  return scopeIgnoredTopSegments.has(String(relPath ?? '').split('/')[0] ?? '');
}

export function sourceRootsLabel(sourceRoots) {
  return sourceRoots.map((r) => (r === '.' ? 'raiz do repositório' : `${r}/`)).join(', ');
}

export function hasRootLayoutCode(repositoryRoot) {
  try {
    return readdirSync(repositoryRoot, { withFileTypes: true })
      .some((e) => e.isFile() && rootLayoutCodeExtensionPattern.test(e.name)
        && !/^(?:eslint|vitest|vite|jest|tailwind|postcss|babel|webpack|rollup|svelte|next|nuxt)\.config\./u.test(e.name));
  } catch { return false; }
}
const fallbackSourceRoots = ['app', 'lib'];
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function validateCommandArgv(raw, fieldName) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((part) => typeof part === 'string' && part.length > 0)) {
    throw new Error(`invalid_project_config:${fieldName}`);
  }
  return [...raw];
}

const defaultCaseInsensitiveFs = process.platform === 'darwin' || process.platform === 'win32';

function escapeRegexExceptStar(value) {
  return value.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*');
}

function normalizeProtectedEntry(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\.\//u, '');
  if (!trimmed || trimmed.includes('..') || trimmed.startsWith('/')) return null;
  if (/\/\*+$/u.test(trimmed)) {
    const base = trimmed.replace(/\/\*+$/u, '').replace(/\/+$/u, '');
    return base ? `${base}/` : null;
  }
  return trimmed.endsWith('/') ? `${trimmed.replace(/\/+$/u, '')}/` : trimmed.replace(/\/+$/u, '');
}

function readProjectConfigObject(repositoryRoot) {
  if (!repositoryRoot) return null;
  const configPath = resolve(repositoryRoot, '.harness/config/project.json');
  const res = readSafeJson(configPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (res.status === 'MISSING') return null;
  if (res.status === 'UNSAFE_PATH' || res.status === 'TOO_LARGE') {
    throw new Error('unsafe_project_config_symlink');
  }
  if (res.status === 'INVALID_JSON' || res.status === 'INVALID_UTF8') {
    throw new Error('invalid_project_config');
  }
  const parsed = res.value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_project_config');
  }
  return parsed;
}

function parseProjectRoot(rawProjectRoot) {
  if (typeof rawProjectRoot !== 'string' || rawProjectRoot.trim().length === 0) return null;
  const cleanRoot = rawProjectRoot.trim().replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (!cleanRoot || cleanRoot === '.') return null;
  const topSegment = cleanRoot.split('/')[0] ?? '';
  if (forbiddenSourceRoots.has(topSegment) || cleanRoot.includes('..') || cleanRoot.startsWith('/')) {
    throw new Error(`invalid_project_config:projectRoot:${rawProjectRoot}`);
  }
  return cleanRoot;
}

function parseConfiguredSourceRoots(rawSourceRoots) {
  if (!Array.isArray(rawSourceRoots) || rawSourceRoots.length === 0) return null;
  return rawSourceRoots.filter((s) => typeof s === 'string' && s.trim().length > 0);
}

function parseTestReportFile(rawTestReportFile) {
  if (rawTestReportFile === undefined || rawTestReportFile === null) return null;
  if (typeof rawTestReportFile !== 'string') {
    throw new Error('invalid_project_config:testReportFile');
  }
  const cleanReport = rawTestReportFile.trim().replace(/^\.\//u, '');
  if (!cleanReport || cleanReport.startsWith('/') || isAbsolute(cleanReport) || cleanReport.split(/[\\/]/u).includes('..')) {
    throw new Error(`invalid_project_config:testReportFile:${rawTestReportFile}`);
  }
  return cleanReport.replaceAll('\\', '/');
}

function parseExtraChecks(rawExtraChecks) {
  if (!Array.isArray(rawExtraChecks)) return [];
  const extraChecks = [];
  for (const item of rawExtraChecks) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) {
      throw new Error('invalid_project_config:extraChecks');
    }
    const command = validateCommandArgv(item.command, `extraChecks.${item.name}`);
    if (!command) throw new Error(`invalid_project_config:extraChecks.${item.name}`);
    extraChecks.push({ name: item.name.trim(), command });
  }
  return extraChecks;
}

const astAdapterExtPattern = /^\.[a-z0-9]{1,10}$/u;

function parseAstAdapters(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_project_config:astAdapters');
  }
  /** @type {Record<string, string[]>} */
  const adapters = {};
  for (const [rawExt, rawCmd] of Object.entries(raw)) {
    const ext = rawExt.trim().toLowerCase();
    if (!astAdapterExtPattern.test(ext)) {
      throw new Error(`invalid_project_config:astAdapters:${rawExt}`);
    }
    if (isReservedJsTsExtension(ext)) {
      throw new Error(`invalid_project_config:astAdapters_reserved_extension:${ext}`);
    }
    const cmd = validateCommandArgv(rawCmd, `astAdapters.${ext}`);
    if (!cmd) throw new Error(`invalid_project_config:astAdapters.${ext}`);
    adapters[ext] = cmd;
  }
  return Object.keys(adapters).length > 0 ? adapters : null;
}

function parseIndependentReviewerId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 128) throw new Error('invalid_project_config:independentReviewerId');
  return raw.trim();
}

function parseSensitivePaths(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('invalid_project_config:sensitivePaths');
  const entries = [];
  for (const item of raw) {
    if (typeof item !== 'string' || isAbsolute(item.trim())) {
      throw new Error('invalid_project_config:sensitivePaths');
    }
    const normalized = normalizeProtectedEntry(item);
    if (!normalized) throw new Error('invalid_project_config:sensitivePaths');
    entries.push(normalized);
  }
  return [...new Set(entries)].sort(compareCodeUnits);
}

function parseShellAllowRules(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('invalid_project_config:shellSafety.allowRules');
  const rules = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 128) {
      throw new Error('invalid_project_config:shellSafety.allowRules');
    }
    rules.push(item.trim());
  }
  return [...new Set(rules)].sort(compareCodeUnits);
}

function parseExtraDenyStringField(value, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  }
  return value.trim();
}

function validateExtraDenyRegex(rawPattern) {
  if (typeof rawPattern !== 'string' || !rawPattern.trim() || rawPattern.length > 256) {
    throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  }
  try {
    const compiled = new RegExp(rawPattern, 'iu');
    if (!compiled.source) throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  } catch {
    throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  }
  return rawPattern;
}

function parseSingleExtraDenyPattern(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  }
  const entry = /** @type {Record<string, unknown>} */ (item);
  const id = parseExtraDenyStringField(entry['id'], 128);
  const pattern = validateExtraDenyRegex(entry['pattern']);
  const rawReason = entry['reason'];
  const reason = rawReason === undefined || rawReason === null
    ? null
    : parseExtraDenyStringField(rawReason, 512);
  return { id, pattern, reason };
}

function parseShellExtraDenyPatterns(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('invalid_project_config:shellSafety.extraDenyPatterns');
  return raw.map(parseSingleExtraDenyPattern);
}

function parseShellSafety(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_project_config:shellSafety');
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const rawEnabled = obj['enabled'];
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    throw new Error('invalid_project_config:shellSafety.enabled');
  }
  return {
    enabled: rawEnabled === undefined ? true : rawEnabled,
    allowRules: parseShellAllowRules(obj['allowRules']),
    extraDenyPatterns: parseShellExtraDenyPatterns(obj['extraDenyPatterns']),
  };
}

function parseSelfDev(raw) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw new Error('invalid_project_config:selfDev');
  return raw;
}

function parseOptionalModel(raw, field) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 128) {
    throw new Error(`invalid_project_config:${field}`);
  }
  return raw.trim();
}

function parseConfigObject(raw, field) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`invalid_project_config:${field}`);
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj['enabled'] !== undefined && typeof obj['enabled'] !== 'boolean') {
    throw new Error(`invalid_project_config:${field}.enabled`);
  }
  return obj;
}

function parseBoundedInt(raw, { fallback, min, max, field }) {
  const value = raw === undefined ? fallback : raw;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`invalid_project_config:${field}`);
  }
  return value;
}

// Caçador opt-in: sem config ele nunca roda (default seguro — nenhum modelo
// gratuito que treina com requisições é acionado por omissão). O host declara
// o comando que chama o modelo; Aegis só passa demanda+rascunho via stdin.
function assertHunterKeys(obj) {
  const allowed = ['enabled', 'command', 'preset', 'baseUrl', 'apiKeyEnv', 'trainsOnRequests', 'model', 'robotModel', 'maxQuestions', 'timeoutMs', 'envAllowlist'];
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new Error(`invalid_project_config:ambiguityHunter.${key}`);
  }
}

function presetTargetFrom(obj, preset) {
  if (!preset) return { baseUrl: null, apiKeyEnv: null };
  let baseUrl;
  try { baseUrl = validateDetectorBaseUrl(obj['baseUrl']); }
  catch { throw new Error('invalid_project_config:ambiguityHunter.baseUrl'); }
  if (!isValidEnvName(obj['apiKeyEnv'])) throw new Error('invalid_project_config:ambiguityHunter.apiKeyEnv');
  return { baseUrl, apiKeyEnv: obj['apiKeyEnv'] };
}

function parseHunterAllowlist(obj) {
  const rawAllowlist = obj['envAllowlist'] === undefined ? [] : obj['envAllowlist'];
  if (!Array.isArray(rawAllowlist) || !rawAllowlist.every((k) => isValidEnvName(k))) {
    throw new Error('invalid_project_config:ambiguityHunter.envAllowlist');
  }
  return [...new Set(rawAllowlist)];
}

function parseHunterPreset(obj) {
  const preset = obj['preset'] === undefined ? null : obj['preset'];
  if (preset !== null && preset !== DETECTOR_PRESET) throw new Error('invalid_project_config:ambiguityHunter.preset');
  if (!preset && (obj['baseUrl'] !== undefined || obj['apiKeyEnv'] !== undefined)) {
    throw new Error('invalid_project_config:ambiguityHunter.preset_required');
  }
  return preset;
}

function parseAmbiguityHunter(raw) {
  // Bloco novo inválido não bricka o fluxo: vira erro registrado e o
  // caçador falha aberto no ledger (fail-open prometido).
  try {
    const obj = parseConfigObject(raw, 'ambiguityHunter');
    if (!obj) return null;
    assertHunterKeys(obj);
    // Minúsculas aceitas (http_proxy); nome que muda execução, nunca.
    const envAllowlist = parseHunterAllowlist(obj);
    const preset = parseHunterPreset(obj);
    // Desligado estaciona: preset inválido não gera erro nem ledger a cada brief.
    if (obj['enabled'] !== true) {
      return {
        enabled: false, command: null, preset, baseUrl: null, apiKeyEnv: null,
        trainsOnRequests: false, model: parseOptionalModel(obj['model'], 'ambiguityHunter.model'),
        robotModel: parseOptionalModel(obj['robotModel'], 'ambiguityHunter.robotModel'),
        maxQuestions: 2, timeoutMs: 120_000, envAllowlist,
      };
    }
    const command = validateCommandArgv(obj['command'], 'ambiguityHunter.command') ?? null;
    if (preset && command) throw new Error('invalid_project_config:ambiguityHunter.preset_and_command');
    if (obj['trainsOnRequests'] !== undefined && typeof obj['trainsOnRequests'] !== 'boolean') {
      throw new Error('invalid_project_config:ambiguityHunter.trainsOnRequests');
    }
    const model = parseOptionalModel(obj['model'], 'ambiguityHunter.model');
    const presetTarget = presetTargetFrom(obj, preset);
    return {
      enabled: obj['enabled'] === true,
      command,
      preset,
      baseUrl: presetTarget.baseUrl,
      apiKeyEnv: presetTarget.apiKeyEnv,
      trainsOnRequests: obj['trainsOnRequests'] === true || isTrainingModel(model),
      model,
      robotModel: parseOptionalModel(obj['robotModel'], 'ambiguityHunter.robotModel'),
      maxQuestions: parseBoundedInt(obj['maxQuestions'], { fallback: 2, min: 1, max: 3, field: 'ambiguityHunter.maxQuestions' }),
      timeoutMs: parseBoundedInt(obj['timeoutMs'], { fallback: 120_000, min: 1_000, max: 600_000, field: 'ambiguityHunter.timeoutMs' }),
      envAllowlist,
    };
  } catch (err) {
    return { enabled: false, error: String(err instanceof Error ? err.message : err) };
  }
}

// Probe executável opt-in no close: casos declarados pelo projeto, nunca
// inferidos da prosa do contrato. Sem config, o gate é só sintaxe/truncamento.
function parseProbeFile(raw) {
  const file = typeof raw === 'string' ? raw.trim().replace(/^\.\//u, '') : '';
  if (!file || file.startsWith('/') || file.split('/').includes('..')) {
    throw new Error('invalid_project_config:syntaxProbe.cases.file');
  }
  return file;
}

function probeCaseName(name, file) {
  return typeof name === 'string' && name.trim() ? name.trim() : file;
}

function parseProbeCase(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('invalid_project_config:syntaxProbe.cases');
  }
  const c = /** @type {Record<string, unknown>} */ (item);
  const file = parseProbeFile(c['file']);
  if (c['call'] !== undefined && !(typeof c['call'] === 'string' && c['call'].trim())) {
    throw new Error('invalid_project_config:syntaxProbe.cases.call');
  }
  if (c['args'] !== undefined && !Array.isArray(c['args'])) {
    throw new Error('invalid_project_config:syntaxProbe.cases.args');
  }
  return {
    file,
    name: probeCaseName(c['name'], file),
    call: typeof c['call'] === 'string' ? c['call'].trim() : 'default',
    args: Array.isArray(c['args']) ? c['args'] : [],
    expect: c['expect'],
  };
}

function parseSyntaxProbe(raw) {
  try {
    const obj = parseConfigObject(raw, 'syntaxProbe');
    if (!obj) return null;
    for (const key of Object.keys(obj)) {
      if (!['enabled', 'cases'].includes(key)) throw new Error(`invalid_project_config:syntaxProbe.${key}`);
    }
    const rawCases = obj['cases'] === undefined ? [] : obj['cases'];
    if (!Array.isArray(rawCases) || rawCases.length > 20) {
      throw new Error('invalid_project_config:syntaxProbe.cases');
    }
    return { enabled: obj['enabled'] !== false, cases: rawCases.map(parseProbeCase) };
  } catch (err) {
    // Inválido: o close falha fechado; casos declarados nunca somem em silêncio.
    return { enabled: true, cases: [], error: String(err instanceof Error ? err.message : err) };
  }
}

/**
 * Lê configuração opcional do projeto em `.harness/config/project.json` (fora de `src/`).
 * Permite definir `projectRoot`, `sourceRoots`, `protectedPaths`, `sensitivePaths`, `shellSafety`,
 * `selfDev` (exceção declarada do anti-bypass Fase 4: só o repo que desenvolve o próprio
 * Aegis declara `true`; consumidor omite e o hook nega leitura de internos do pacote),
 * `testReportFile` e comandos customizados (ex.: Vitest, `tsconfig.app.json`, ESLint próprio e guardrails)
 * sem alterar código do harness.
 */
function parseAstLanguagesConfig(raw) {
  try { return { astLanguages: normalizeAstLanguages(raw), astLanguagesError: null }; }
  catch (err) { return { astLanguages: [], astLanguagesError: String(err instanceof Error ? err.message : err) }; }
}

export function loadProjectConfig(repositoryRoot) {
  const parsed = readProjectConfigObject(repositoryRoot);
  if (!parsed) {
    return {
      projectRoot: null,
      sourceRoots: null,
      protectedPaths: [],
      sensitivePaths: [],
      shellSafety: null,
      testReportFile: null,
      typecheckCommand: undefined,
      lintCommand: undefined,
      testCommand: undefined,
      extraChecks: [],
      astAdapters: null,
      astLanguages: null,
    astLanguagesError: null,
      independentReviewerId: null,
      selfDev: false,
      ambiguityHunter: null,
      syntaxProbe: null,
    };
  }
  const protectedPaths = Array.isArray(parsed.protectedPaths)
    ? [...new Set(parsed.protectedPaths.map(normalizeProtectedEntry).filter(Boolean))]
    : [];

  return {
    projectRoot: parseProjectRoot(parsed.projectRoot),
    sourceRoots: parseConfiguredSourceRoots(parsed.sourceRoots),
    protectedPaths,
    sensitivePaths: parseSensitivePaths(parsed.sensitivePaths),
    shellSafety: parseShellSafety(parsed.shellSafety),
    testReportFile: parseTestReportFile(parsed.testReportFile),
    typecheckCommand: validateCommandArgv(parsed.typecheckCommand, 'typecheckCommand'),
    lintCommand: validateCommandArgv(parsed.lintCommand, 'lintCommand'),
    testCommand: validateCommandArgv(parsed.testCommand, 'testCommand'),
    extraChecks: parseExtraChecks(parsed.extraChecks),
    astAdapters: parseAstAdapters(parsed.astAdapters),
    ...parseAstLanguagesConfig(parsed.astLanguages),
    independentReviewerId: parseIndependentReviewerId(parsed.independentReviewerId),
    selfDev: parseSelfDev(parsed.selfDev),
    ambiguityHunter: parseAmbiguityHunter(parsed.ambiguityHunter),
    syntaxProbe: parseSyntaxProbe(parsed.syntaxProbe),
  };
}

export function resolveRuntimePaths(root) {
  const harnessDir = resolve(root, '.harness');
  const runtimeDir = resolve(harnessDir, 'runtime');
  return {
    root,
    runtimeDir,
    briefMdPath: resolve(runtimeDir, 'brief.md'),
    briefMetaPath: resolve(runtimeDir, 'brief-meta.json'),
    contractMdPath: resolve(runtimeDir, 'contract.md'),
    contractJsonPath: resolve(runtimeDir, 'contract.json'),
    contractVerifiedPath: resolve(runtimeDir, 'contract-verified.json'),
    lastCheckPath: resolve(runtimeDir, 'last-check.json'),
    reviewStampPath: resolve(runtimeDir, 'contract-review.json'),
    diffReviewStampPath: resolve(runtimeDir, 'diff-review.json'),
    skeletonJsonPath: resolve(runtimeDir, 'workspace_skeleton.json'),
  };
}

function selectConfiguredSourceRoots(repositoryRoot, explicitRoots) {
  if (Array.isArray(explicitRoots) && explicitRoots.length > 0) return explicitRoots;
  const rawSrcDirs = process.env['AEGIS_SRC_DIRS'];
  if (rawSrcDirs) {
    return rawSrcDirs.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return loadProjectConfig(repositoryRoot).sourceRoots;
}

function normalizeAndCollapseSourceRoots(configured) {
  const normalized = [...new Set(configured.map((r) => {
    const clean = r.trim().replace(/\/+$/u, '');
    if (clean === '.' || clean === './') return '.';
    return clean.replace(/^\.\//u, '');
  }))].sort(compareCodeUnits);
  for (const root of normalized) {
    if (root === '.') continue;
    const topSegment = root.split('/')[0];
    if (!root || forbiddenSourceRoots.has(topSegment) || root.split('/').includes('..') || root.startsWith('/')) {
      throw new Error(`invalid_source_root:${root}`);
    }
  }
  if (normalized.includes('.')) return ['.'];
  const collapsed = [];
  for (const root of normalized) {
    if (!collapsed.some((parent) => root.startsWith(`${parent}/`))) {
      collapsed.push(root);
    }
  }
  return collapsed;
}

/**
 * @param {string} repositoryRoot
 * @param {string[] | null} [explicitRoots]
 */
export function resolveSourceRoots(repositoryRoot, explicitRoots = null) {
  const configured = selectConfiguredSourceRoots(repositoryRoot, explicitRoots);
  if (configured && configured.length > 0) {
    return normalizeAndCollapseSourceRoots(configured);
  }
  if (existsSync(resolve(repositoryRoot, 'src'))) return ['src'];
  const detected = fallbackSourceRoots.filter((dir) => existsSync(resolve(repositoryRoot, dir)));
  if (detected.length > 0) return detected;
  if (hasRootLayoutCode(repositoryRoot)) return ['.'];
  return ['src'];
}

function resolveNearestRealPath(targetPath) {
  const abs = resolve(targetPath);
  const missingSegments = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missingSegments.unshift(current.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
    current = parent;
  }
  const base = existsSync(current) ? realpathSync(current) : current;
  return missingSegments.length > 0 ? resolve(base, ...missingSegments) : base;
}

export function hasSymlinkComponent(repositoryRoot, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let current = resolve(repositoryRoot);
  for (const part of parts) {
    current = resolve(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      break;
    }
  }
  return false;
}

function isDirectSymlink(absPath) {
  try {
    return lstatSync(absPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveRealRootPrefix(repositoryRoot) {
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return { realRoot, rootPrefix };
}

export function normalizeRepoRelativePath(repositoryRoot, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null;
  const trimmed = rawPath.trim();
  const { realRoot, rootPrefix } = resolveRealRootPrefix(repositoryRoot);
  const rawAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(repositoryRoot, trimmed);
  if (isDirectSymlink(rawAbs)) return null;

  const realAbs = resolveNearestRealPath(rawAbs);
  if (realAbs !== realRoot && !realAbs.startsWith(rootPrefix)) {
    return null;
  }
  const rel = relative(realRoot, realAbs);
  const portable = (sep === '\\' ? rel.replaceAll('\\', '/') : rel).replace(/^\.\//u, '');
  if (!portable || hasSymlinkComponent(realRoot, portable)) {
    return null;
  }
  return portable;
}

export function isInsideProductRoots(relPath, sourceRoots) {
  if (!relPath || relPath === '.') return false;
  return sourceRoots.some((root) => (root === '.'
    ? !rootLayoutExcludedTopSegments.has(relPath.split('/')[0] ?? '')
    : relPath === root || relPath.startsWith(`${root}/`)));
}

export function isProtectedPath(relPath, protectedPaths = [], { caseInsensitive = defaultCaseInsensitiveFs } = {}) {
  if (!relPath || !Array.isArray(protectedPaths) || protectedPaths.length === 0) return false;
  const candidate = caseInsensitive ? relPath.toLowerCase() : relPath;
  return protectedPaths.some((rawEntry) => {
    const entry = normalizeProtectedEntry(rawEntry);
    if (!entry) return false;
    if (entry.endsWith('/')) {
      const normEntry = caseInsensitive ? entry.toLowerCase() : entry;
      return candidate === normEntry.slice(0, -1) || candidate.startsWith(normEntry);
    }
    if (entry.includes('*')) {
      const re = new RegExp(`^${escapeRegexExceptStar(entry)}$`, caseInsensitive ? 'iu' : 'u');
      return re.test(relPath);
    }
    const normEntry = caseInsensitive ? entry.toLowerCase() : entry;
    return candidate === normEntry;
  });
}

export function isEditableProductPath(relPath, sourceRoots, protectedPaths = []) {
  return isInsideProductRoots(relPath, sourceRoots) && !isProtectedPath(relPath, protectedPaths);
}

export function splitRootRelativePath(filePath, sourceRoots = ['src', 'app', 'lib']) {
  const sorted = [...(sourceRoots ?? ['src', 'app', 'lib'])].sort((a, b) => b.length - a.length);
  if (sorted.includes('.')) return { root: '.', rel: filePath };
  for (const root of sorted) {
    if (filePath.startsWith(`${root}/`)) {
      return { root, rel: filePath.slice(root.length + 1) };
    }
  }
  const idx = filePath.indexOf('/');
  return idx >= 0
    ? { root: filePath.slice(0, idx), rel: filePath.slice(idx + 1) }
    : { root: '', rel: filePath };
}

const jsTestSuffixPattern = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const pyPrefixTestPattern = /^test_(.+)\.py$/u;
const pySuffixTestPattern = /^(.+)_test\.py$/u;
const productCodeExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/u;

function normalizePortablePath(filePath) {
  return String(filePath ?? '').replaceAll('\\', '/');
}


function extractSameDirTestStem(base) {
  if (jsTestSuffixPattern.test(base)) return base.replace(jsTestSuffixPattern, '');
  if (base === 'conftest.py') return null;
  const pyPre = base.match(pyPrefixTestPattern);
  if (pyPre) return pyPre[1];
  const pySuf = base.match(pySuffixTestPattern);
  if (pySuf) return pySuf[1];
  return null;
}

export function extractTestFileStem(filePath) {
  const normalized = normalizePortablePath(filePath);
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  return extractSameDirTestStem(base);
}

export function isProductTestPath(relPath) {
  return extractTestFileStem(relPath) !== null;
}

function companionProductStem(relPath) {
  const normalized = normalizePortablePath(relPath);
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const stem = extractSameDirTestStem(base);
  if (!stem) return null;
  return slashIdx >= 0 ? `${normalized.slice(0, slashIdx)}/${stem}` : stem;
}

function productFileStem(relPath) {
  return normalizePortablePath(relPath).replace(productCodeExtensionPattern, '');
}

/**
 * Fonte única de autorização de caminho dentro das raízes de produto:
 * - match exato com caminho listado em authorizedPaths; ou
 * - arquivo de teste companheiro (*.test.* / *.spec.*) com mesmo stem de um arquivo de produto autorizado.
 * Não concede passe-livre para editar/apagar testes alheios.
 */
export function isPathCovered(relPath, authorizedPaths) {
  if (!Array.isArray(authorizedPaths) || authorizedPaths.length === 0) return false;
  const directMatch = authorizedPaths.some((allowed) => (
    relPath === allowed
    || (allowed.endsWith('/') && relPath.startsWith(allowed))
  ));
  if (directMatch) return true;
  const testStem = companionProductStem(relPath);
  if (!testStem) return false;
  return authorizedPaths.some((allowed) => (
    !allowed.endsWith('/')
    && !isProductTestPath(allowed)
    && productFileStem(allowed) === testStem
  ));
}

/**
 * Normaliza caminhos `--allow` contra a fronteira editável, num só lugar.
 * Modos: `first` para no 1º inválido (guard de escrita), `collect` junta
 * todos os inválidos (violações de escopo), `filter` descarta inválidos em
 * silêncio (projeção de escritas permitidas). Ordem de entrada preservada.
 * @param {{
 *   repositoryRoot: string,
 *   allowPaths: string[],
 *   sourceRoots: string[],
 *   protectedPaths?: string[],
 *   mode?: 'first' | 'collect' | 'filter',
 * }} options
 * @returns {{ normalized: string[], invalid: string[] }}
 */
export function normalizeAllowPaths({ repositoryRoot, allowPaths, sourceRoots, protectedPaths = [], mode = 'collect' }) {
  const normalized = [];
  const invalid = [];
  for (const raw of allowPaths ?? []) {
    const rel = normalizeRepoRelativePath(repositoryRoot, raw);
    if (!rel || !isEditableProductPath(rel, sourceRoots, protectedPaths) || sourceRoots.includes(rel)) {
      invalid.push(raw);
      if (mode === 'first') break;
    } else {
      normalized.push(rel);
    }
  }
  return { normalized, invalid: mode === 'filter' ? [] : invalid };
}

export async function readCachedSkeleton(paths, expectedSnapshotDigest = null) {
  const res = readSafeJson(paths.skeletonJsonPath, {
    repositoryRoot: paths?.root,
    maxBytes: defaultMaxSkeletonReadBytes,
  });
  if (res.status !== 'OK') return null;
  const parsed = res.value;
  if (expectedSnapshotDigest && parsed?.sourceSnapshotDigest !== expectedSnapshotDigest) {
    return null;
  }
  return parsed?.workspaceSkeleton ?? parsed;
}

function hasUnsafeControlCharacter(text) {
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if ((codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0A) || codePoint === 0x7F) {
      return true;
    }
  }
  return false;
}

export function captureDemand(args, { maxBytes = maxDemandBytes } = {}) {
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== 'string') {
    throw new Error('invalid_demand_arity');
  }
  const effectiveMaxBytes = Number.isInteger(maxBytes) && maxBytes > 0
    ? Math.min(maxBytes, maxIssueDemandBytes)
    : maxDemandBytes;
  const text = args[0].replace(/\r\n?/gu, '\n').normalize('NFC');
  if (text.trim().length === 0) {
    throw new Error('empty_demand');
  }
  if (hasUnsafeControlCharacter(text)) {
    throw new Error('unsafe_control_character');
  }
  if (Buffer.byteLength(text, 'utf8') > effectiveMaxBytes) {
    throw new Error('input_too_large');
  }
  return text;
}

function portableRelativePath(repositoryRoot, absolutePath) {
  const nativePath = relative(repositoryRoot, absolutePath);
  return sep === '\\' ? nativePath.replaceAll('\\', '/') : nativePath;
}

function computeSourceSnapshotDigest(files, ignoredEntries, sourceRoots = ['src']) {
  return canonicalDigest({
    sourceRoot: sourceRoots.length === 1 ? sourceRoots[0] : sourceRoots,
    files,
    ignoredEntries,
  });
}

function isReusableWorkspaceSkeleton(cachedSkeleton, expectedCacheKey) {
  if (!cachedSkeleton || typeof cachedSkeleton !== 'object') return false;
  if (cachedSkeleton.schema !== 'aegis.workspace_skeleton.v1') return false;
  if (!Array.isArray(cachedSkeleton.degraded) || !Array.isArray(cachedSkeleton.adapterImports)) return false;
  if (cachedSkeleton.cacheKey !== expectedCacheKey) return false;
  const { digest, ...unsigned } = cachedSkeleton;
  return canonicalDigest(unsigned) === digest;
}

// Em cache hit nenhum adaptador roda: imports/degradados vêm do skeleton
// cacheado. byPath presente (mesmo vazio) impede fallback por arquivo.
function astAnalysisFromCachedSkeleton(cachedSkeleton) {
  const byPath = new Map();
  const activeExtensions = new Set();
  for (const entry of cachedSkeleton.adapterImports) {
    if (!entry || typeof entry.path !== 'string' || !Array.isArray(entry.imports)) continue;
    byPath.set(entry.path, {
      ok: true, symbols: [], imports: entry.imports, identifiers: new Map(), testAnalysis: null,
    });
    activeExtensions.add(extname(entry.path).toLowerCase());
  }
  const degradedPaths = new Map();
  const degradedExtensions = new Set();
  for (const entry of cachedSkeleton.degraded) {
    if (!entry || typeof entry.path !== 'string') continue;
    degradedPaths.set(entry.path, entry.reason);
    if (typeof entry.reason === 'string' && entry.reason.startsWith('adapter')) {
      degradedExtensions.add(extname(entry.path).toLowerCase());
    }
    if (entry.reason === 'no_ast_adapter') degradedExtensions.add(extname(entry.path).toLowerCase());
  }
  return { byPath, activeExtensions, degradedExtensions, degradedPaths, cacheHit: true };
}

function classifySkippedFileReason(state, entryName, relativePath) {
  if (isProtectedPath(relativePath, state.protectedPaths)) return 'PROTECTED_PATH';
  const ext = extname(entryName).toLowerCase();
  if (ignoredFilenames.has(entryName) || nonCodeExtensions.has(ext)) return 'NON_CODE_ASSET';
  if (state.files.length >= discoveryFileLimit) return 'FILE_LIMIT_REACHED';
  return null;
}

function classifySizeLimitReason(byteLength, singleFileByteLimit, scannedBytes) {
  if (byteLength > singleFileByteLimit) return 'TOO_LARGE';
  if (scannedBytes + byteLength > discoveryByteLimit) return 'BYTE_BUDGET_EXCEEDED';
  return null;
}

function decodeObservedFile(relativePath, sourceBytes) {
  const file = {
    path: relativePath,
    bytes: sourceBytes.byteLength,
    digest: sha256(sourceBytes),
    kind: 'UTF8_TEXT',
  };
  if (sourceBytes.includes(0)) {
    return { file: { ...file, kind: 'BINARY' }, record: null };
  }
  try {
    return { file, record: { path: relativePath, text: utf8Decoder.decode(sourceBytes) } };
  } catch {
    return { file: { ...file, kind: 'INVALID_UTF8' }, record: null };
  }
}

function recordObservedFile(state, entryName, absolutePath, relativePath) {
  const preReason = classifySkippedFileReason(state, entryName, relativePath);
  if (preReason) {
    state.ignoredEntries.push({ path: relativePath, reason: preReason });
    return;
  }
  const statReason = classifySizeLimitReason(statSync(absolutePath).size, state.singleFileByteLimit, state.scannedBytes);
  if (statReason) {
    state.ignoredEntries.push({ path: relativePath, reason: statReason });
    return;
  }
  const sourceBytes = readFileSync(absolutePath);
  const readReason = classifySizeLimitReason(sourceBytes.byteLength, state.singleFileByteLimit, state.scannedBytes);
  if (readReason) {
    state.ignoredEntries.push({ path: relativePath, reason: readReason });
    return;
  }
  state.scannedBytes += sourceBytes.byteLength;
  state.sourceBytesByPath.set(relativePath, sourceBytes);
  const { file, record } = decodeObservedFile(relativePath, sourceBytes);
  state.files.push(file);
  if (record) state.sourceRecords.push(record);
}

function inspectObservedDirectory(state, directory) {
  const entries = readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => compareCodeUnits(left.name, right.name));
  for (const entry of entries) {
    state.visitedEntries += 1;
    if (state.visitedEntries > discoveryEntryLimit) {
      state.ignoredEntries.push({ path: portableRelativePath(state.repositoryRoot, directory), reason: 'ENTRY_LIMIT_REACHED' });
      return;
    }
    const absolutePath = resolve(directory, entry.name);
    const relativePath = portableRelativePath(state.repositoryRoot, absolutePath);
    if (bidirectionalControlPattern.test(relativePath)) {
      throw new Error('unsafe_source_path');
    }
    if (entry.isSymbolicLink()) {
      state.ignoredEntries.push({ path: relativePath, reason: 'SYMLINK' });
      continue;
    }
    if (entry.isDirectory()) {
      if (ignoredDirectories.has(entry.name)) continue;
      if (isProtectedPath(relativePath, state.protectedPaths)) {
        state.ignoredEntries.push({ path: relativePath, reason: 'PROTECTED_PATH' });
        continue;
      }
      inspectObservedDirectory(state, absolutePath);
      continue;
    }
    if (entry.isFile()) {
      recordObservedFile(state, entry.name, absolutePath, relativePath);
    }
  }
}

function validateSourceRootDirectory(repositoryRoot, relRoot, realRepoPrefix) {
  const absRepo = resolve(repositoryRoot);
  const absRoot = resolve(absRepo, relRoot);
  const repoPrefix = absRepo.endsWith(sep) ? absRepo : `${absRepo}${sep}`;
  if (absRoot !== absRepo && !absRoot.startsWith(repoPrefix)) {
    throw new Error(`invalid_source_root:${relRoot}`);
  }
  if (!existsSync(absRoot)) return null;
  const rootMetadata = lstatSync(absRoot);
  if (rootMetadata.isSymbolicLink()) {
    throw new Error('discovery_source_root_symlink');
  }
  if (!rootMetadata.isDirectory()) {
    throw new Error('invalid_source_root');
  }
  const realAbsRoot = realpathSync(absRoot);
  if (realAbsRoot !== realRepoPrefix.slice(0, -1) && !realAbsRoot.startsWith(realRepoPrefix)) {
    throw new Error('discovery_source_root_symlink');
  }
  return absRoot;
}

/** @param {{ skipSkeleton: any, cachedWorkspaceSkeleton: any, cachedSnapshotDigest: any, sourceSnapshotDigest: any, sourceRecords: any, astAdapters: any, astLanguages?: string[] | null }} options */
function resolveWorkspaceSkeleton({
  skipSkeleton,
  cachedWorkspaceSkeleton,
  cachedSnapshotDigest,
  sourceSnapshotDigest,
  sourceRecords,
  astAdapters,
  astLanguages = null,
}) {
  if (skipSkeleton) return { workspaceSkeleton: null, astAnalysis: null };
  const expectedCacheKey = computeSkeletonCacheKey({ astAdapters, astLanguages, sourceRecords });
  const canReuseCache = isReusableWorkspaceSkeleton(cachedWorkspaceSkeleton, expectedCacheKey)
    && cachedSnapshotDigest !== null
    && cachedSnapshotDigest === sourceSnapshotDigest;
  if (canReuseCache) {
    return {
      workspaceSkeleton: cachedWorkspaceSkeleton,
      astAnalysis: astAnalysisFromCachedSkeleton(cachedWorkspaceSkeleton),
    };
  }
  const astAnalysis = analyzeFilesWithAstAdapters(sourceRecords, { astAdapters, astLanguages });
  return {
    workspaceSkeleton: buildWorkspaceSkeleton(sourceRecords, { astAdapters, astLanguages, astAnalysis }),
    astAnalysis,
  };
}

function resolveDiscoveryStatus(files, ignoredEntries) {
  if (files.some(({ kind }) => kind === 'UTF8_TEXT')) return 'SOURCE_OBSERVED';
  if (files.length > 0 || ignoredEntries.length > 0) return 'NO_TEXT_SOURCE';
  return 'EMPTY_SOURCE';
}

/**
 * Varredura local segura e determinística sobre as raízes de código (padrão: src/,
 * configurável via AEGIS_SRC_DIRS ou autodetect app/lib), pulando arquivos gigantes
 * individuais (> 256 KB) sem abortar a descoberta do restante do projeto.
 */
export function observeWorkspace(repositoryRoot, {
  cachedWorkspaceSkeleton = null,
  cachedSnapshotDigest = null,
  sourceRoots = null,
  singleFileByteLimit = maxSingleFileBytes,
  skipSkeleton = false,
} = {}) {
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const { protectedPaths, astAdapters, astLanguages } = loadProjectConfig(repositoryRoot);
  /** @type {Array<{ path: string, text: string }>} */
  const sourceRecords = [];
  /** @type {Array<{ path: string, bytes: number, digest: string, kind: string }>} */
  const files = [];
  /** @type {Array<{ path: string, reason: string }>} */
  const ignoredEntries = [];
  const state = {
    repositoryRoot,
    protectedPaths,
    singleFileByteLimit,
    sourceRecords,
    sourceBytesByPath: new Map(),
    files,
    ignoredEntries,
    visitedEntries: 0,
    scannedBytes: 0,
  };
  const { rootPrefix: realRepoPrefix } = resolveRealRootPrefix(repositoryRoot);

  for (const relRoot of effectiveRoots) {
    const absRoot = validateSourceRootDirectory(repositoryRoot, relRoot, realRepoPrefix);
    if (absRoot) inspectObservedDirectory(state, absRoot);
  }

  state.files.sort((left, right) => compareCodeUnits(left.path, right.path));
  state.ignoredEntries.sort((left, right) => compareCodeUnits(left.path, right.path));
  state.sourceRecords.sort((left, right) => compareCodeUnits(left.path, right.path));

  const sourceSnapshotDigest = computeSourceSnapshotDigest(state.files, state.ignoredEntries, effectiveRoots);
  const { workspaceSkeleton, astAnalysis } = resolveWorkspaceSkeleton({
    skipSkeleton,
    cachedWorkspaceSkeleton,
    cachedSnapshotDigest,
    sourceSnapshotDigest,
    sourceRecords: state.sourceRecords,
    astAdapters,
    astLanguages,
  });

  const discovery = {
    sourceRoot: effectiveRoots.length === 1 ? effectiveRoots[0] : effectiveRoots.join(','),
    sourceRoots: effectiveRoots,
    status: resolveDiscoveryStatus(state.files, state.ignoredEntries),
    files: state.files,
    ignoredEntries: state.ignoredEntries,
    visitedEntries: state.visitedEntries,
    scannedBytes: state.scannedBytes,
    sourceSnapshotDigest,
    workspaceSkeleton,
  };
  return { discovery, sourceBytesByPath: state.sourceBytesByPath, workspaceSkeleton, astAnalysis };
}

export function discoverWorkspace(repositoryRoot, options = {}) {
  return observeWorkspace(repositoryRoot, options).discovery;
}

export function inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest, options = {}) {
  if (!expectedSnapshotDigest) {
    return { workspaceFreshness: 'NO_BASELINE' };
  }
  try {
    const currentSnapshotDigest = discoverWorkspace(repositoryRoot, { ...options, skipSkeleton: true }).sourceSnapshotDigest;
    return {
      workspaceFreshness: currentSnapshotDigest === expectedSnapshotDigest
        ? 'MATCHES_BASELINE'
        : 'CHANGED_SINCE_BASELINE',
      currentSnapshotDigest,
    };
  } catch (error) {
    return {
      workspaceFreshness: 'UNAVAILABLE',
      reason: error instanceof Error ? error.message : 'unknown_error',
    };
  }
}
