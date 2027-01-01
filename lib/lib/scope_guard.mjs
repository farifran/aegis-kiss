import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  authorizedPathsFromData,
  readSafeContract,
  resolveGitHeadSha,
  validateContractStamp,
  verifyContract,
} from './contract_verifier.mjs';
import {
  isHarnessRuntimePath,
  parseGitNameStatusZ,
  parseGitPorcelainZ,
  runGitCommand,
  runGitStatusPorcelain,
} from './review_delta.mjs';
import {
  hasSymlinkComponent,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isScopeIgnoredPath,
  normalizeAllowPaths,
  normalizeRepoRelativePath,
  sourceRootsLabel,
} from './workspace_observer.mjs';

const gitScopeTimeoutMs = 60_000;

// Configurar reviewer independente é ato humano de governança fora do escopo
// de produto: mudança só em independentReviewerId não é violação de fronteira
// (senão o close manda reverter a config e o S4.2 perde o reviewer: loop).
// Qualquer outra chave alterada continua violação.
export function isReviewerConfigOnlyChange(repositoryRoot, relPath) {
  if (relPath !== '.harness/config/project.json') return false;
  try {
    const current = JSON.parse(readFileSync(resolve(repositoryRoot, relPath), 'utf8'));
    const head = runGitCommand(['show', `HEAD:${relPath}`], repositoryRoot, { trimOutput: false });
    const base = head.ok ? JSON.parse(head.output) : {};
    const strip = (config) => {
      const { independentReviewerId: _ignored, ...rest } = config ?? {};
      return rest;
    };
    return canonicalJson(strip(current)) === canonicalJson(strip(base));
  } catch {
    return false;
  }
}

// Instalar/atualizar o próprio Aegis (tarball local, GitHub oficial ou npm)
// altera package.json/lock protegidos e travava o check antes de qualquer
// teste (fricção Askesis real). Isenção estreita: só a entrada
// @farifran/aegis muda, origem confiável, resto idêntico ao HEAD.
const AEGIS_SPEC_RE = /^(?:file:[^\s]*farifran-aegis-[^\s]*\.tgz|github:farifran\/aegis-kiss(?:#[0-9a-f]{7,40})?|[\^~]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
function omitKey(obj, key) {
  return Object.fromEntries(Object.entries(obj).filter(([entryKey]) => entryKey !== key));
}
function stripAegisEntry(obj, key) {
  if (!obj || typeof obj !== 'object') return obj;
  const copy = { ...obj };
  if (copy[key] && typeof copy[key] === 'object') {
    copy[key] = omitKey(copy[key], '@farifran/aegis');
  }
  return copy;
}
function trustedResolvedUrl(resolved) {
  return resolved === ''
    || /^https:\/\/registry\.npmjs\.org\/@farifran\/aegis\/-\//u.test(resolved)
    || /^git\+https:\/\/github\.com\/farifran\/aegis-kiss(?:\.git)?(?:#|$)/u.test(resolved)
    || /^file:[^\s]*farifran-aegis-[^\s]*\.tgz$/u.test(resolved);
}

function trustedAegisLockEntry(current, base) {
  const resolvedEntry = current.packages?.['node_modules/@farifran/aegis'];
  if (!resolvedEntry) return true;
  if (!trustedResolvedUrl(String(resolvedEntry.resolved ?? '')) || resolvedEntry.hasInstallScript === true) return false;
  const extraDeps = Object.keys(resolvedEntry.dependencies ?? {}).filter((d) => !(base.packages?.['node_modules/@farifran/aegis']?.dependencies?.[d]));
  return !(extraDeps.length > 0 && base.packages?.['node_modules/@farifran/aegis']);
}

function stripAegisLock(doc) {
  const copy = { ...doc };
  if (copy.packages && typeof copy.packages === 'object') {
    const packages = { ...copy.packages };
    copy.packages = omitKey(packages, 'node_modules/@farifran/aegis');
    if (copy.packages['']) copy.packages[''] = stripAegisEntry(copy.packages[''], 'devDependencies');
  }
  if (copy.dependencies && typeof copy.dependencies === 'object') {
    copy.dependencies = omitKey(copy.dependencies, '@farifran/aegis');
  }
  return copy;
}

function trustedAegisSpec(current) {
  const spec = current.devDependencies?.['@farifran/aegis']
    ?? current.packages?.['']?.devDependencies?.['@farifran/aegis'];
  return typeof spec === 'string' && AEGIS_SPEC_RE.test(spec);
}

export function isAegisInstallOnlyChange(repositoryRoot, relPath) {
  if (relPath !== 'package.json' && relPath !== 'package-lock.json') return false;
  try {
    const current = JSON.parse(readFileSync(resolve(repositoryRoot, relPath), 'utf8'));
    const head = runGitCommand(['show', `HEAD:${relPath}`], repositoryRoot, { trimOutput: false });
    if (!head.ok) return false;
    const base = JSON.parse(head.output);
    if (!trustedAegisSpec(current)) return false;
    if (!trustedAegisLockEntry(current, base)) return false;
    const strip = relPath === 'package-lock.json' ? stripAegisLock : (doc) => stripAegisEntry(doc, 'devDependencies');
    return canonicalJson(strip(current)) === canonicalJson(strip(base));
  } catch {
    return false;
  }
}

function normalizeOutsideScopePaths(repositoryRoot, allowOutsidePaths) {
  /** @type {Set<string>} */
  const normalizedOutside = new Set();
  for (const raw of allowOutsidePaths) {
    const rel = normalizeRepoRelativePath(repositoryRoot, raw);
    if (rel) normalizedOutside.add(rel);
  }
  return normalizedOutside;
}

function normalizeScopeAllowPaths({ repositoryRoot, allowPaths, sourceRoots, protectedPaths, violations }) {
  const { normalized, invalid } = normalizeAllowPaths({
    repositoryRoot, allowPaths, sourceRoots, protectedPaths, mode: 'collect',
  });
  for (const raw of invalid) {
    violations.push(`--allow inválido fora da fronteira (${sourceRootsLabel(sourceRoots)}): ${raw}`);
  }
  return normalized;
}

function loadChangedGitEntries(repositoryRoot, baseCommitSha) {
  if (baseCommitSha) {
    const diffRes = runGitCommand(['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', baseCommitSha], repositoryRoot, {
      trimOutput: false,
      timeoutMs: gitScopeTimeoutMs,
    });
    const untRes = runGitCommand(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], repositoryRoot, {
      trimOutput: false,
      timeoutMs: gitScopeTimeoutMs,
    });
    if (!diffRes.ok || !untRes.ok) {
      return {
        ok: false,
        error: 'Falha ao executar git diff/ls-files contra baseCommitSha; não é possível validar fronteira de escopo.',
        changedEntries: [],
        untrackedFiles: new Set(),
      };
    }
    const merged = new Map(parseGitNameStatusZ(diffRes.output).map((item) => [item.path, item]));
    const untrackedFiles = new Set();
    for (const rel of untRes.output.split('\0').filter(Boolean)) {
      untrackedFiles.add(rel);
      if (!merged.has(rel)) merged.set(rel, { path: rel, deleted: false });
    }
    return { ok: true, error: null, changedEntries: [...merged.values()], untrackedFiles };
  }
  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok) {
    return {
      ok: false,
      error: 'Falha ao executar git status; não é possível validar fronteira de escopo.',
      changedEntries: [],
      untrackedFiles: new Set(),
    };
  }
  const { entries, untrackedFiles } = parseGitPorcelainZ(statusRes.output);
  return { ok: true, error: null, changedEntries: entries, untrackedFiles };
}

/** @returns {string[]} */
function resolveScopeAuthorizedPaths({ normalizedAllow, hasContract, contractData, sourceRoots, repositoryRoot, protectedPaths }) {
  if (normalizedAllow.length > 0) return normalizedAllow;
  if (!hasContract || !contractData) return [];
  return authorizedPathsFromData(contractData, sourceRoots, repositoryRoot, protectedPaths).authorizedPaths;
}

function checkAuthorizedScopeEntry({ relPath, isTest, isDeleted, authorizedPaths, allowActive, violations }) {
  if (authorizedPaths.length === 0) return;
  const sourceLabel = allowActive ? '--allow' : 'contract.json';
  if (!isPathCovered(relPath, authorizedPaths)) {
    violations.push(`${relPath} alterado fora dos arquivos autorizados em ${sourceLabel}`);
  } else if (isTest && isDeleted && !authorizedPaths.includes(relPath)) {
    violations.push(`Exclusão de arquivo de teste não autorizada explicitamente em ${sourceLabel}: ${relPath}`);
  }
}

function isScopeExemptEntry(repositoryRoot, relPath) {
  return isHarnessRuntimePath(relPath) || isScopeIgnoredPath(relPath)
    || isReviewerConfigOnlyChange(repositoryRoot, relPath)
    || isAegisInstallOnlyChange(repositoryRoot, relPath);
}

/**
 * Classifica entradas alteradas do git em arquivos de produto/teste e registra violações de fronteira, symlink e autorização.
 * @param {{
 *   repositoryRoot: string,
 *   changedEntries: Array<{ path: string, deleted: boolean }>,
 *   sourceRoots: string[],
 *   protectedPaths: string[],
 *   normalizedOutside: Set<string>,
 *   authorizedPaths: string[],
 *   allowActive: boolean,
 *   violations: string[],
 * }} options
 */
export function classifyChangedScopeEntries({
  repositoryRoot,
  changedEntries,
  sourceRoots,
  protectedPaths,
  normalizedOutside,
  authorizedPaths,
  allowActive,
  violations,
}) {
  const changedProductFiles = [];
  const changedTestFiles = [];
  const changedInProductRoots = [];
  const scopedChangedFiles = [];
  const allowedOutsideFiles = [];
  for (const { path: relPath, deleted } of changedEntries) {
    if (isScopeExemptEntry(repositoryRoot, relPath)) continue;
    scopedChangedFiles.push(relPath);
    if (normalizedOutside.has(relPath)) allowedOutsideFiles.push(relPath);
    if (!isEditableProductPath(relPath, sourceRoots, protectedPaths)) {
      if (!normalizedOutside.has(relPath)) violations.push(`FORA DA FRONTEIRA (${sourceRootsLabel(sourceRoots)}): ${relPath} alterado sem permissão`);
      continue;
    }
    if (hasSymlinkComponent(repositoryRoot, relPath)) {
      violations.push(`SYMLINK proibido na fronteira de produto: ${relPath}`);
      continue;
    }
    changedInProductRoots.push(relPath);
    const absPath = resolve(repositoryRoot, relPath);
    const isTest = isProductTestPath(relPath);
    const isDeleted = deleted || !existsSync(absPath);
    if (isTest && !isDeleted) changedTestFiles.push(absPath);
    else if (!isTest) changedProductFiles.push(relPath);
    checkAuthorizedScopeEntry({ relPath, isTest, isDeleted, authorizedPaths, allowActive, violations });
  }
  return { changedProductFiles, changedTestFiles, changedInProductRoots, scopedChangedFiles, allowedOutsideFiles };
}

function warnIfHeadAdvanced(repositoryRoot, baseCommitSha, warnings) {
  if (!baseCommitSha) return;
  const currentHead = resolveGitHeadSha(repositoryRoot);
  if (currentHead && currentHead !== baseCommitSha) {
    warnings.push(
      `HEAD atual (${currentHead.slice(0, 12)}) avançou desde o selo (${baseCommitSha.slice(0, 12)}). Se houve git pull ou commit manual, reexecute ${aegisCommand} brief e ${aegisCommand} verify-contract; caso contrário, reverta commits/arquivos fora do escopo.`,
    );
  }
}

function checkScopeCompletenessErrors({
  repositoryRoot,
  contractPath,
  sourceRoots,
  hasContract,
  allowActive,
  changedInProductRoots,
  authorizedPaths,
  violations,
}) {
  if (hasContract && !allowActive && changedInProductRoots.length === 0) {
    violations.push(`Nenhuma alteração encontrada nas raízes de produto (${sourceRootsLabel(sourceRoots)}) sob contrato ativo.`);
    return;
  }
  if (changedInProductRoots.length > 0 && authorizedPaths.length === 0) {
    violations.push(hasContract
      ? `contrato ativo não declara caminhos autorizados em ${sourceRootsLabel(sourceRoots)} para: ${changedInProductRoots.join(', ')}`
      : `Alterações em ${sourceRootsLabel(sourceRoots)} sem contrato ativo nem --allow (${changedInProductRoots.join(', ')})`);
    return;
  }
  if (hasContract && !allowActive && changedInProductRoots.length > 0) {
    const structural = verifyContract({ repositoryRoot, contractPath, sourceRoots, skipFileLineChecks: true });
    if (!structural.ok) violations.push(...structural.errors.map((err) => `Contrato inválido: ${err}`));
  }
}

function validateScopeCompleteness(params) {
  if (params.violations.length === 0) {
    checkScopeCompletenessErrors(params);
  }
  if (params.violations.length > 0) {
    warnIfHeadAdvanced(params.repositoryRoot, params.baseCommitSha, params.warnings);
  }
}

function appendContractReadViolations(contractRead, violations) {
  if (contractRead.status === 'SYMLINK_OR_INVALID') violations.push('contract.json não pode ser symlink ou não-arquivo.');
  if (contractRead.status === 'MD_ONLY') violations.push('contract.md sem contract.json não é contrato (render somente leitura); submeta um decision.json via observe/act.');
}

function resolveScopeBaseCommitSha({ hasContract, allowActive, repositoryRoot, contractPath, sourceRoots, violations, warnings }) {
  if (hasContract && allowActive) {
    warnings.push('--allow ativo: contrato presente foi desativado para esta checagem.');
    return null;
  }
  if (!hasContract) return null;
  const stampCheck = validateContractStamp({ repositoryRoot, contractPath, sourceRoots });
  if (!stampCheck.ok) {
    violations.push(stampCheck.reason ?? 'Selo do contrato inválido.');
    return null;
  }
  return stampCheck.baseCommitSha;
}

/**
 * Vigia o escopo git do repositório (ancorado em baseCommitSha quando houver contrato validado, fail-closed).
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   sourceRoots: string[],
 *   protectedPaths?: string[],
 *   allowPaths?: string[],
 *   allowOutsidePaths?: string[],
 * }} options
 */
export function checkGitScope({
  repositoryRoot,
  contractPath,
  sourceRoots,
  protectedPaths = [],
  allowPaths = [],
  allowOutsidePaths = [],
}) {
  /** @type {string[]} */
  const violations = [];
  /** @type {string[]} */
  const warnings = [];
  let baseCommitSha = null;
  const failScope = (msg) => {
    violations.push(msg);
    return {
      skipped: false, ok: false, changedProductFiles: [], changedTestFiles: [],
      scopedChangedFiles: [], allowedOutsideFiles: [], baseCommitSha, untrackedFiles: new Set(), violations, warnings,
    };
  };

  const normalizedAllow = normalizeScopeAllowPaths({ repositoryRoot, allowPaths, sourceRoots, protectedPaths, violations });
  const normalizedOutside = normalizeOutsideScopePaths(repositoryRoot, allowOutsidePaths);
  if (!runGitCommand(['rev-parse', '--is-inside-work-tree'], repositoryRoot, { timeoutMs: gitScopeTimeoutMs }).ok) {
    return failScope('Repositório git ausente ou inacessível; não é possível validar fronteira de escopo (use --skip-diff se intencional).');
  }

  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  appendContractReadViolations(contractRead, violations);
  const hasContract = contractRead.status === 'OK' || contractRead.status === 'MD_ONLY' || contractRead.status === 'INVALID_JSON';
  const allowActive = normalizedAllow.length > 0;

  baseCommitSha = resolveScopeBaseCommitSha({
    hasContract, allowActive, repositoryRoot, contractPath, sourceRoots, violations, warnings,
  });

  const loaded = loadChangedGitEntries(repositoryRoot, baseCommitSha);
  if (loaded.error) return failScope(loaded.error);

  const authorizedPaths = resolveScopeAuthorizedPaths({
    normalizedAllow, hasContract, contractData: contractRead.data, sourceRoots, repositoryRoot, protectedPaths,
  });
  const { changedProductFiles, changedTestFiles, changedInProductRoots, scopedChangedFiles, allowedOutsideFiles } = classifyChangedScopeEntries({
    repositoryRoot, changedEntries: loaded.changedEntries, sourceRoots, protectedPaths, normalizedOutside, authorizedPaths, allowActive, violations,
  });
  validateScopeCompleteness({
    repositoryRoot, contractPath, sourceRoots, hasContract, allowActive, changedInProductRoots, authorizedPaths, baseCommitSha, violations, warnings,
  });
  return {
    skipped: false, ok: violations.length === 0, changedProductFiles, changedTestFiles,
    scopedChangedFiles, allowedOutsideFiles, baseCommitSha, untrackedFiles: loaded.untrackedFiles, violations, warnings,
  };
}
