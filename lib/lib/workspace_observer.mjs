import { Buffer } from 'node:buffer';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { TextDecoder } from 'node:util';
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
]);
const ignoredFilenames = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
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

function parseContractReviewConfig(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_project_config:contractReview');
  }
  for (const [k, v] of Object.entries(raw)) {
    if (secretFieldPattern.test(k) || (typeof v === 'string' && secretValuePattern.test(v.trim()))) {
      throw new Error('invalid_project_config:contractReview_secret_forbidden');
    }
  }
  const enabled = Boolean(raw.enabled);
  const endpoint = raw.endpoint !== undefined
    ? (typeof raw.endpoint === 'string' && raw.endpoint.trim() ? validateReviewEndpoint(raw.endpoint.trim()) : (() => { throw new Error('invalid_project_config:contractReview.endpoint'); })())
    : 'https://opencode.ai/zen/v1/chat/completions';
  const model = raw.model !== undefined
    ? (typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : (() => { throw new Error('invalid_project_config:contractReview.model'); })())
    : 'muse-ember-1.0';
  /** @type {string | null} */
  let effort = 'max';
  if (raw.effort !== undefined) {
    if (raw.effort === null) effort = null;
    else if (typeof raw.effort === 'string' && allowedReviewEfforts.has(raw.effort.trim().toLowerCase())) effort = raw.effort.trim().toLowerCase();
    else throw new Error(`invalid_project_config:contractReview.effort:${raw.effort}`);
  }
  const apiKeyEnv = raw.apiKeyEnv !== undefined
    ? (typeof raw.apiKeyEnv === 'string' && envVarNamePattern.test(raw.apiKeyEnv.trim())
      ? raw.apiKeyEnv.trim()
      : (() => { throw new Error(`invalid_project_config:contractReview.apiKeyEnv:${raw.apiKeyEnv}`); })())
    : 'OPENCODE_API_KEY';
  const autoOnDryRun = raw.autoOnDryRun !== undefined ? Boolean(raw.autoOnDryRun) : true;
  const timeoutMs = raw.timeoutMs !== undefined
    ? (Number.isInteger(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 300_000
      ? raw.timeoutMs
      : (() => { throw new Error('invalid_project_config:contractReview.timeoutMs'); })())
    : 60_000;

  return { enabled, endpoint, model, effort, apiKeyEnv, autoOnDryRun, timeoutMs };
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

/**
 * Lê configuração opcional do projeto em `.harness/config/project.json` (fora de `src/`).
 * Permite definir `projectRoot`, `sourceRoots`, `protectedPaths`, `testReportFile` e comandos customizados
 * (ex.: Vitest, `tsconfig.app.json`, ESLint próprio e guardrails) sem alterar código do harness.
 */
export function loadProjectConfig(repositoryRoot) {
  const empty = {
    projectRoot: null,
    sourceRoots: null,
    protectedPaths: [],
    testReportFile: null,
    typecheckCommand: undefined,
    lintCommand: undefined,
    testCommand: undefined,
    extraChecks: [],
    contractReview: null,
  };
  if (!repositoryRoot) return empty;
  const configPath = resolve(repositoryRoot, '.harness/config/project.json');
  let stats;
  try {
    stats = lstatSync(configPath);
  } catch {
    return empty;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error('unsafe_project_config_symlink');
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_project_config');
  }

  let projectRoot = null;
  if (typeof parsed.projectRoot === 'string' && parsed.projectRoot.trim().length > 0) {
    const cleanRoot = parsed.projectRoot.trim().replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (cleanRoot && cleanRoot !== '.') {
      const topSegment = cleanRoot.split('/')[0];
      if (forbiddenSourceRoots.has(topSegment) || cleanRoot.includes('..') || cleanRoot.startsWith('/')) {
        throw new Error(`invalid_project_config:projectRoot:${parsed.projectRoot}`);
      }
      projectRoot = cleanRoot;
    }
  }

  const sourceRoots = Array.isArray(parsed.sourceRoots) && parsed.sourceRoots.length > 0
    ? parsed.sourceRoots.filter((s) => typeof s === 'string' && s.trim().length > 0)
    : null;

  const protectedPaths = Array.isArray(parsed.protectedPaths)
    ? [...new Set(parsed.protectedPaths.map(normalizeProtectedEntry).filter(Boolean))]
    : [];

  let testReportFile = null;
  if (parsed.testReportFile !== undefined && parsed.testReportFile !== null) {
    if (typeof parsed.testReportFile !== 'string') {
      throw new Error('invalid_project_config:testReportFile');
    }
    const cleanReport = parsed.testReportFile.trim().replace(/^\.\//u, '');
    if (!cleanReport || cleanReport.startsWith('/') || isAbsolute(cleanReport) || cleanReport.split(/[\\/]/u).includes('..')) {
      throw new Error(`invalid_project_config:testReportFile:${parsed.testReportFile}`);
    }
    testReportFile = cleanReport.replaceAll('\\', '/');
  }

  const extraChecks = [];
  if (Array.isArray(parsed.extraChecks)) {
    for (const item of parsed.extraChecks) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) {
        throw new Error('invalid_project_config:extraChecks');
      }
      const command = validateCommandArgv(item.command, `extraChecks.${item.name}`);
      if (!command) throw new Error(`invalid_project_config:extraChecks.${item.name}`);
      extraChecks.push({ name: item.name.trim(), command });
    }
  }

  return {
    projectRoot,
    sourceRoots,
    protectedPaths,
    testReportFile,
    typecheckCommand: validateCommandArgv(parsed.typecheckCommand, 'typecheckCommand'),
    lintCommand: validateCommandArgv(parsed.lintCommand, 'lintCommand'),
    testCommand: validateCommandArgv(parsed.testCommand, 'testCommand'),
    extraChecks,
    contractReview: parseContractReviewConfig(parsed.contractReview),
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

/**
 * @param {string} repositoryRoot
 * @param {string[] | null} [explicitRoots]
 */
export function resolveSourceRoots(repositoryRoot, explicitRoots = null) {
  const rawSrcDirs = process.env['AEGIS_SRC_DIRS'];
  const projectConfig = (!Array.isArray(explicitRoots) || explicitRoots.length === 0) && !rawSrcDirs
    ? loadProjectConfig(repositoryRoot)
    : null;
  const configured = Array.isArray(explicitRoots) && explicitRoots.length > 0
    ? explicitRoots
    : (rawSrcDirs
      ? rawSrcDirs.split(',').map((s) => s.trim()).filter(Boolean)
      : (projectConfig?.sourceRoots ?? null));
  if (configured && configured.length > 0) {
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

export function normalizeRepoRelativePath(repositoryRoot, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null;
  const trimmed = rawPath.trim();
  const realRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;

  const rawAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(repositoryRoot, trimmed);
  try {
    if (lstatSync(rawAbs).isSymbolicLink()) return null;
  } catch {
    // Arquivo novo ainda inexistente no disco: continua validação nos ancestrais.
  }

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

const productTestSuffixPattern = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const productCodeExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;

export function isProductTestPath(relPath) {
  return productTestSuffixPattern.test(relPath);
}

function companionProductStem(relPath) {
  if (!productTestSuffixPattern.test(relPath)) return null;
  return relPath.replace(productTestSuffixPattern, '');
}

function productFileStem(relPath) {
  return relPath.replace(productCodeExtensionPattern, '');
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
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const sourceRecords = [];
  const sourceBytesByPath = new Map();
  const files = [];
  const ignoredEntries = [];
  let visitedEntries = 0;
  let scannedBytes = 0;

  function inspectDirectory(directory) {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => compareCodeUnits(left.name, right.name));
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > discoveryEntryLimit) {
        ignoredEntries.push({ path: portableRelativePath(repositoryRoot, directory), reason: 'ENTRY_LIMIT_REACHED' });
        return;
      }
      const absolutePath = resolve(directory, entry.name);
      const relativePath = portableRelativePath(repositoryRoot, absolutePath);
      if (bidirectionalControlPattern.test(relativePath)) {
        throw new Error('unsafe_source_path');
      }
      if (entry.isSymbolicLink()) {
        ignoredEntries.push({ path: relativePath, reason: 'SYMLINK' });
        continue;
      }
      if (entry.isDirectory()) {
        if (ignoredDirectories.has(entry.name)) continue;
        if (isProtectedPath(relativePath, protectedPaths)) {
          ignoredEntries.push({ path: relativePath, reason: 'PROTECTED_PATH' });
          continue;
        }
        inspectDirectory(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isProtectedPath(relativePath, protectedPaths)) {
        ignoredEntries.push({ path: relativePath, reason: 'PROTECTED_PATH' });
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      if (ignoredFilenames.has(entry.name) || nonCodeExtensions.has(ext)) {
        ignoredEntries.push({ path: relativePath, reason: 'NON_CODE_ASSET' });
        continue;
      }
      if (files.length >= discoveryFileLimit) {
        ignoredEntries.push({ path: relativePath, reason: 'FILE_LIMIT_REACHED' });
        continue;
      }

      const metadata = statSync(absolutePath);
      if (metadata.size > singleFileByteLimit) {
        ignoredEntries.push({ path: relativePath, reason: 'TOO_LARGE' });
        continue;
      }
      if (scannedBytes + metadata.size > discoveryByteLimit) {
        ignoredEntries.push({ path: relativePath, reason: 'BYTE_BUDGET_EXCEEDED' });
        continue;
      }

      const sourceBytes = readFileSync(absolutePath);
      if (sourceBytes.byteLength > singleFileByteLimit) {
        ignoredEntries.push({ path: relativePath, reason: 'TOO_LARGE' });
        continue;
      }
      if (scannedBytes + sourceBytes.byteLength > discoveryByteLimit) {
        ignoredEntries.push({ path: relativePath, reason: 'BYTE_BUDGET_EXCEEDED' });
        continue;
      }
      scannedBytes += sourceBytes.byteLength;
      sourceBytesByPath.set(relativePath, sourceBytes);
      const file = {
        path: relativePath,
        bytes: sourceBytes.byteLength,
        digest: sha256(sourceBytes),
        kind: 'UTF8_TEXT',
      };
      if (sourceBytes.includes(0)) {
        file.kind = 'BINARY';
        files.push(file);
        continue;
      }
      let sourceText;
      try {
        sourceText = utf8Decoder.decode(sourceBytes);
      } catch {
        file.kind = 'INVALID_UTF8';
        files.push(file);
        continue;
      }
      files.push(file);
      sourceRecords.push({ path: relativePath, text: sourceText });
    }
  }

  const realRepoRoot = existsSync(repositoryRoot) ? realpathSync(repositoryRoot) : resolve(repositoryRoot);
  const realRepoPrefix = realRepoRoot.endsWith(sep) ? realRepoRoot : `${realRepoRoot}${sep}`;

  for (const relRoot of effectiveRoots) {
    const absRoot = resolve(repositoryRoot, relRoot);
    const repoPrefix = repositoryRoot.endsWith(sep) ? repositoryRoot : `${repositoryRoot}${sep}`;
    if (!absRoot.startsWith(repoPrefix)) {
      throw new Error(`invalid_source_root:${relRoot}`);
    }
    if (!existsSync(absRoot)) continue;
    const rootMetadata = lstatSync(absRoot);
    if (rootMetadata.isSymbolicLink()) {
      throw new Error('discovery_source_root_symlink');
    }
    if (!rootMetadata.isDirectory()) {
      throw new Error('invalid_source_root');
    }
    const realAbsRoot = realpathSync(absRoot);
    if (!realAbsRoot.startsWith(realRepoPrefix)) {
      throw new Error('discovery_source_root_symlink');
    }
    inspectDirectory(absRoot);
  }

  files.sort((left, right) => compareCodeUnits(left.path, right.path));
  ignoredEntries.sort((left, right) => compareCodeUnits(left.path, right.path));
  sourceRecords.sort((left, right) => compareCodeUnits(left.path, right.path));

  const sourceSnapshotDigest = computeSourceSnapshotDigest(files, ignoredEntries, effectiveRoots);
  const canReuseCache = isReusableWorkspaceSkeleton(cachedWorkspaceSkeleton)
    && cachedSnapshotDigest !== null
    && cachedSnapshotDigest === sourceSnapshotDigest;
  const workspaceSkeleton = skipSkeleton
    ? null
    : (canReuseCache ? cachedWorkspaceSkeleton : buildWorkspaceSkeleton(sourceRecords));
  const hasTextSource = files.some(({ kind }) => kind === 'UTF8_TEXT');

  const discovery = {
    sourceRoot: effectiveRoots.length === 1 ? effectiveRoots[0] : effectiveRoots.join(','),
    sourceRoots: effectiveRoots,
    status: hasTextSource
      ? 'SOURCE_OBSERVED'
      : (files.length > 0 || ignoredEntries.length > 0 ? 'NO_TEXT_SOURCE' : 'EMPTY_SOURCE'),
    files,
    ignoredEntries,
    visitedEntries,
    scannedBytes,
    sourceSnapshotDigest,
    workspaceSkeleton,
  };
  return { discovery, sourceBytesByPath, workspaceSkeleton };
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
