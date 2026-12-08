import { Buffer } from 'node:buffer';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { TextDecoder } from 'node:util';
import { analyzeFilesWithAstAdapters, isReservedJsTsExtension } from './ast_adapters.mjs';
import { canonicalDigest, compareCodeUnits, sha256 } from './canonical_json.mjs';
import { buildWorkspaceSkeleton } from './workspace_skeleton.mjs';

export const maxDemandBytes = 65_536;
export const maxIssueDemandBytes = 262_144;
const maxSingleFileBytes = 262_144;

const discoveryFileLimit = 1024;
const discoveryEntryLimit = 4096;
const discoveryByteLimit = 8_388_608;
const bidirectionalControlPattern = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const ignoredDirectories = new Set([
  'node_modules', '.git', '.github', '.vite', 'dist', 'build', 'coverage', '.turbo', '.next',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);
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
  '.', '..', '.git', '.github', '.harness', 'scripts', 'node_modules',
]);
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

const envVarNamePattern = /^[A-Z][A-Z0-9_]{1,63}$/u;
const allowedReviewEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const secretFieldPattern = /^(?:api[_-]?key|token|secret|password|authorization)$/iu;
const secretValuePattern = /(?:^oc_sk_|^sk-[A-Za-z0-9]|^AIza[0-9A-Za-z_-]{20}|^ghp_[A-Za-z0-9]{20})/u;

function validateReviewEndpoint(raw) {
  let parsedUrl;
  try {
    parsedUrl = new URL(raw);
  } catch {
    throw new Error(`invalid_project_config:contractReview.endpoint:${raw}`);
  }
  const isLocalHttp = parsedUrl.protocol === 'http:' && (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
  if (parsedUrl.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`invalid_project_config:contractReview.endpoint:${raw}`);
  }
  return parsedUrl.toString();
}

function assertNoReviewSecrets(raw) {
  for (const [k, v] of Object.entries(raw)) {
    if (secretFieldPattern.test(k) || (typeof v === 'string' && secretValuePattern.test(v.trim()))) {
      throw new Error('invalid_project_config:contractReview_secret_forbidden');
    }
  }
}

function parseReviewEndpoint(rawEndpoint) {
  if (rawEndpoint === undefined) return 'https://opencode.ai/zen/v1/chat/completions';
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    throw new Error('invalid_project_config:contractReview.endpoint');
  }
  return validateReviewEndpoint(rawEndpoint.trim());
}

function parseReviewModel(rawModel) {
  if (rawModel === undefined) return 'muse-ember-1.0';
  if (typeof rawModel !== 'string' || !rawModel.trim()) {
    throw new Error('invalid_project_config:contractReview.model');
  }
  return rawModel.trim();
}

/** @returns {string | null} */
function parseReviewEffort(rawEffort) {
  if (rawEffort === undefined) return 'max';
  if (rawEffort === null) return null;
  if (typeof rawEffort === 'string') {
    const normalized = rawEffort.trim().toLowerCase();
    if (allowedReviewEfforts.has(normalized)) return normalized;
  }
  throw new Error(`invalid_project_config:contractReview.effort:${rawEffort}`);
}

function parseReviewApiKeyEnv(rawApiKeyEnv) {
  if (rawApiKeyEnv === undefined) return 'OPENCODE_API_KEY';
  if (typeof rawApiKeyEnv === 'string' && envVarNamePattern.test(rawApiKeyEnv.trim())) {
    return rawApiKeyEnv.trim();
  }
  throw new Error(`invalid_project_config:contractReview.apiKeyEnv:${rawApiKeyEnv}`);
}

function parseReviewTimeoutMs(rawTimeoutMs) {
  if (rawTimeoutMs === undefined) return 60_000;
  if (Number.isInteger(rawTimeoutMs) && rawTimeoutMs >= 1000 && rawTimeoutMs <= 300_000) {
    return rawTimeoutMs;
  }
  throw new Error('invalid_project_config:contractReview.timeoutMs');
}

function parseContractReviewConfig(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_project_config:contractReview');
  }
  assertNoReviewSecrets(raw);
  return {
    enabled: Boolean(raw.enabled),
    endpoint: parseReviewEndpoint(raw.endpoint),
    model: parseReviewModel(raw.model),
    effort: parseReviewEffort(raw.effort),
    apiKeyEnv: parseReviewApiKeyEnv(raw.apiKeyEnv),
    autoOnDryRun: raw.autoOnDryRun !== undefined ? Boolean(raw.autoOnDryRun) : true,
    timeoutMs: parseReviewTimeoutMs(raw.timeoutMs),
  };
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
  let stats;
  try {
    stats = lstatSync(configPath);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('unsafe_project_config_symlink');
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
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

/**
 * Lê configuração opcional do projeto em `.harness/config/project.json` (fora de `src/`).
 * Permite definir `projectRoot`, `sourceRoots`, `protectedPaths`, `testReportFile` e comandos customizados
 * (ex.: Vitest, `tsconfig.app.json`, ESLint próprio e guardrails) sem alterar código do harness.
 */
export function loadProjectConfig(repositoryRoot) {
  const parsed = readProjectConfigObject(repositoryRoot);
  if (!parsed) {
    return {
      projectRoot: null,
      sourceRoots: null,
      protectedPaths: [],
      testReportFile: null,
      typecheckCommand: undefined,
      lintCommand: undefined,
      testCommand: undefined,
      extraChecks: [],
      contractReview: null,
      astAdapters: null,
    };
  }
  const protectedPaths = Array.isArray(parsed.protectedPaths)
    ? [...new Set(parsed.protectedPaths.map(normalizeProtectedEntry).filter(Boolean))]
    : [];

  return {
    projectRoot: parseProjectRoot(parsed.projectRoot),
    sourceRoots: parseConfiguredSourceRoots(parsed.sourceRoots),
    protectedPaths,
    testReportFile: parseTestReportFile(parsed.testReportFile),
    typecheckCommand: validateCommandArgv(parsed.typecheckCommand, 'typecheckCommand'),
    lintCommand: validateCommandArgv(parsed.lintCommand, 'lintCommand'),
    testCommand: validateCommandArgv(parsed.testCommand, 'testCommand'),
    extraChecks: parseExtraChecks(parsed.extraChecks),
    contractReview: parseContractReviewConfig(parsed.contractReview),
    astAdapters: parseAstAdapters(parsed.astAdapters),
  };
}

export function resolveRuntimePaths(root) {
  const harnessDir = resolve(root, '.harness');
  const runtimeDir = resolve(harnessDir, 'runtime');
  return {
    root,
    harnessDir,
    runtimeDir,
    localEnvPath: resolve(harnessDir, 'local.env'),
    briefMdPath: resolve(runtimeDir, 'brief.md'),
    briefMetaPath: resolve(runtimeDir, 'brief-meta.json'),
    contractMdPath: resolve(runtimeDir, 'contract.md'),
    contractReviewedPath: resolve(runtimeDir, 'contract-reviewed.json'),
    contractVerifiedPath: resolve(runtimeDir, 'contract-verified.json'),
    lastCheckPath: resolve(runtimeDir, 'last-check.json'),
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
  const normalized = [...new Set(configured.map((r) => r.replace(/^\.\//u, '').replace(/\/+$/u, '')))].sort(compareCodeUnits);
  for (const root of normalized) {
    const topSegment = root.split('/')[0];
    if (!root || forbiddenSourceRoots.has(topSegment) || root.includes('..') || root.startsWith('/')) {
      throw new Error(`invalid_source_root:${root}`);
    }
  }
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
  return detected.length > 0 ? detected : ['src'];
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
  return sourceRoots.some((root) => relPath === root || relPath.startsWith(`${root}/`));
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
const goTestPattern = /^(.+)_test\.go$/u;
const rustSuffixTestPattern = /^(.+)_test\.rs$/u;
const rustTestsDirPattern = /(?:^|\/)tests\/([^/]+)\.rs$/u;
const shPrefixTestPattern = /^test_(.+)\.(?:sh|bash|bats)$/u;
const shSuffixTestPattern = /^(.+)_test\.(?:sh|bash|bats)$/u;
const batsPlainTestPattern = /^(.+)\.bats$/u;
const productCodeExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|sh|bash|html|htm)$/u;

function normalizePortablePath(filePath) {
  return String(filePath ?? '').replaceAll('\\', '/');
}

function extractShellTestStem(base) {
  if (base === 'test_helper.bash') return null;
  const pre = base.match(shPrefixTestPattern);
  if (pre) return pre[1];
  const suf = base.match(shSuffixTestPattern);
  if (suf) return suf[1];
  const bats = base.match(batsPlainTestPattern);
  return bats ? bats[1] : null;
}

function extractSameDirTestStem(base) {
  if (jsTestSuffixPattern.test(base)) return base.replace(jsTestSuffixPattern, '');
  if (base === 'conftest.py') return null;
  const pyPre = base.match(pyPrefixTestPattern);
  if (pyPre) return pyPre[1];
  const pySuf = base.match(pySuffixTestPattern);
  if (pySuf) return pySuf[1];
  const goMatch = base.match(goTestPattern);
  if (goMatch) return goMatch[1];
  const rustMatch = base.match(rustSuffixTestPattern);
  if (rustMatch) return rustMatch[1];
  return extractShellTestStem(base);
}

export function extractTestFileStem(filePath) {
  const normalized = normalizePortablePath(filePath);
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const directStem = extractSameDirTestStem(base);
  if (directStem) return directStem;
  const rustDirMatch = normalized.match(rustTestsDirPattern);
  return rustDirMatch ? rustDirMatch[1] : null;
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

export async function writeFileAtomic(target, content) {
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const stagingDirectory = await mkdtemp(resolve(parent, '.aegis-write-'));
  const stagedPath = resolve(stagingDirectory, basename(target));
  try {
    await writeFile(stagedPath, content, { encoding: 'utf8', flush: true });
    await rename(stagedPath, target);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

export async function readCachedSkeleton(paths, expectedSnapshotDigest = null) {
  if (!existsSync(paths.skeletonJsonPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(paths.skeletonJsonPath, 'utf8'));
    if (expectedSnapshotDigest && parsed?.sourceSnapshotDigest !== expectedSnapshotDigest) {
      return null;
    }
    return parsed?.workspaceSkeleton ?? parsed;
  } catch {
    return null;
  }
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

function isReusableWorkspaceSkeleton(cachedSkeleton) {
  if (!cachedSkeleton || typeof cachedSkeleton !== 'object') return false;
  if (cachedSkeleton.schema !== 'aegis.workspace_skeleton.v1') return false;
  const { digest, ...unsigned } = cachedSkeleton;
  return canonicalDigest(unsigned) === digest;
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
  const absRoot = resolve(repositoryRoot, relRoot);
  const repoPrefix = repositoryRoot.endsWith(sep) ? repositoryRoot : `${repositoryRoot}${sep}`;
  if (!absRoot.startsWith(repoPrefix)) {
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
  if (!realpathSync(absRoot).startsWith(realRepoPrefix)) {
    throw new Error('discovery_source_root_symlink');
  }
  return absRoot;
}

function resolveWorkspaceSkeleton({
  skipSkeleton,
  cachedWorkspaceSkeleton,
  cachedSnapshotDigest,
  sourceSnapshotDigest,
  sourceRecords,
  astAdapters,
  astAnalysis,
}) {
  if (skipSkeleton) return null;
  const canReuseCache = isReusableWorkspaceSkeleton(cachedWorkspaceSkeleton)
    && cachedSnapshotDigest !== null
    && cachedSnapshotDigest === sourceSnapshotDigest;
  return canReuseCache ? cachedWorkspaceSkeleton : buildWorkspaceSkeleton(sourceRecords, { astAdapters, astAnalysis });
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
  const { protectedPaths, astAdapters } = loadProjectConfig(repositoryRoot);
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
  const astAnalysis = skipSkeleton
    ? null
    : analyzeFilesWithAstAdapters(state.sourceRecords, { astAdapters });
  const workspaceSkeleton = resolveWorkspaceSkeleton({
    skipSkeleton,
    cachedWorkspaceSkeleton,
    cachedSnapshotDigest,
    sourceSnapshotDigest,
    sourceRecords: state.sourceRecords,
    astAdapters,
    astAnalysis,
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
