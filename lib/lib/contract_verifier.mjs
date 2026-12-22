import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { computeArchitectureDigest, findContractArchitectureViolationDetails, loadArchitectureRulesOrNull } from './architecture_rules.mjs';
import { executableCodeExtensionPattern } from './ast_adapters.mjs';
import { compareCodeUnits, escapeRegex } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  computeContractSemanticDigest,
  contractTextFields,
  readContractJsonSource,
} from './contract_json.mjs';
import {
  CONTRACT_STAMP_SCHEMA,
  REVIEW_STAMP_SCHEMA,
  buildContractDiagnostic,
  buildContractSealFlow as buildContractSealFlowFromManifest,
  resolveContractFixHint,
} from './protocol_manifest.mjs';
import {
  defaultMaxSafeReadBytes,
  readSafeJson,
  readSafeUtf8Text,
  removeSafePath,
  resolveSafePathInRoot,
  writeFileAtomicSafe,
} from './safe_fs.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';
import {
  extractTestFileStem,
  inspectWorkspaceFreshness,
  isEditableProductPath,
  isPathCovered,
  isProductTestPath,
  isProtectedPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveSourceRoots,
  sourceRootsLabel,
} from './workspace_observer.mjs';
import { extractFileSymbols } from './workspace_skeleton.mjs';

const forbiddenPathPattern = /(?:\/etc\/|\/proc\/|\/sys\/|~\/|\.\.\/)/u;
const pendingMarkerCaseInsensitivePattern = /(?:\[\s*pendente\b|\bpending_q\d+\b|\btbd\b|\bfixme\b|\ba\s+definir\b|\btodo\s*:)/iu;
const pendingTodoCaseSensitivePattern = /\bTODO\b/u;
const newFileHintPattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\)|novo arquivo|new file)/iu;
const separateTestDirPattern = /(?:^|\/)(?:tests?|__tests__)\//iu;
const ignoredScanDirs = new Set([
  'node_modules', '.git', '.github', '.harness', '.opencode', '.agents', 'dist', 'build', 'coverage', '.next', '.vite', '.turbo',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);
const gitShaPattern = /^[0-9a-f]{7,64}$/iu;
const symbolBeforeRefPattern = /`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:[^`]*)`\s*\(\s*`?$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/iu;

/**
 * @param {{ reseal?: boolean, markdown?: boolean }} [options]
 */
export function buildContractSealFlow(options = {}) {
  return buildContractSealFlowFromManifest(options);
}

function hasPendingMarker(text) {
  return pendingMarkerCaseInsensitivePattern.test(text) || pendingTodoCaseSensitivePattern.test(text);
}

function sameRoots(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((item, idx) => item === right[idx]);
}

/**
 * @param {string} repositoryRoot
 * @param {{ timeoutMs?: number }} [options]
 */
export function resolveGitHeadSha(repositoryRoot, { timeoutMs = defaultGitTimeoutMs } = {}) {
  try {
    const out = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: buildSanitizedGitEnv(),
    }).trim();
    return gitShaPattern.test(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * Lê o contrato cuja única fonte é JSON. Um alvo `.md` resolve para o
 * `contract.json` irmão e devolve o render como evidência (`text`);
 * `.md` sem JSON irmão retorna `MD_ONLY` (rejeitado, nunca parseado).
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 * @returns {{ status: string, text: string | null, data: any, jsonPath: string | null, diagnostics?: any[] }}
 */
export function readSafeContract(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const source = readContractJsonSource(contractPath, { repositoryRoot, maxBytes });
  if (source.status === 'OK') {
    return { status: 'OK', text: source.markdown ?? '', data: source.data, jsonPath: source.jsonPath };
  }
  if (source.status === 'INVALID') {
    return { status: 'INVALID_JSON', text: null, data: null, jsonPath: source.jsonPath, diagnostics: source.diagnostics ?? [] };
  }
  if (source.status === 'UNSAFE') return { status: 'SYMLINK_OR_INVALID', text: null, data: null, jsonPath: source.jsonPath };
  return { status: source.status, text: null, data: null, jsonPath: source.jsonPath };
}

function contractReadFailureReason(contractRead) {
  if (contractRead.status === 'MD_ONLY') {
    return `contract.md sem contract.json não é contrato (render somente leitura); escreva .harness/runtime/decision.json compacto e rode ${aegisCommand} apply.`;
  }
  if (contractRead.status === 'UNSUPPORTED') {
    return 'Contrato deve ser JSON (.json); Markdown é só o render somente leitura de contract.json.';
  }
  if (contractRead.status === 'INVALID_JSON') {
    const first = contractRead.diagnostics?.[0]?.message;
    return first ? `contrato inválido: ${first}` : 'contrato inválido, symlink ou fora do repositório.';
  }
  return 'contrato inválido, symlink ou fora do repositório.';
}

/** @param {any} data */
export function scenarioIdsFromData(data) {
  return (Array.isArray(data?.scenarios) ? data.scenarios : [])
    .map((scenario) => String(scenario?.id ?? '').toUpperCase())
    .filter(Boolean);
}

function normalizeRiskPathToken(raw) {
  return String(raw ?? '').trim()
    .replace(/^['"`(]+/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/u, '')
    .replace(/^\.\//u, '')
    .replaceAll('\\', '/');
}

/**
 * Caminhos autorizados derivados de `authorizedFiles` do JSON, filtrados
 * pela mesma fronteira de produto de guard-path e check.
 * @param {any} data
 * @param {string[]} [sourceRoots]
 * @param {string | null} [repositoryRoot]
 * @param {string[] | null} [protectedPaths]
 * @returns {{ authorizedPaths: string[], newPaths: string[] }}
 */
export function authorizedPathsFromData(data, sourceRoots = ['src', 'app', 'lib'], repositoryRoot = null, protectedPaths = null) {
  const effectiveProtected = protectedPaths ?? (repositoryRoot ? loadProjectConfig(repositoryRoot).protectedPaths : []);
  const authorized = new Set();
  const newPaths = new Set();
  for (const file of Array.isArray(data?.authorizedFiles) ? data.authorizedFiles : []) {
    const raw = String(file?.path ?? '');
    if (!raw || raw.endsWith('/')) continue;
    const normalized = repositoryRoot
      ? normalizeRepoRelativePath(repositoryRoot, raw)
      : raw.replace(/^\.\//u, '').replaceAll('\\', '/');
    if (!normalized || sourceRoots.includes(normalized)) continue;
    if (!isEditableProductPath(normalized, sourceRoots, effectiveProtected)) continue;
    authorized.add(normalized);
    if (file?.isNew === true) newPaths.add(normalized);
  }
  return { authorizedPaths: [...authorized].sort(), newPaths: [...newPaths].sort() };
}

const manifestOrLockfilePattern = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/iu;
const governancePathPattern = /(?:^|\/)ARCHITECTURE\.md$|^\.harness\/config(?:\/|$)/iu;
const acRetirementDirectivePattern = /\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/iu;

function collectInferredRiskSignals({ data, paths, effectiveSensitivePaths, maxNormalAuthorizedFiles }) {
  /** @type {Array<{ code: string, reason: string }>} */
  const signals = [];
  const tokens = (Array.isArray(data?.authorizedFiles) ? data.authorizedFiles : [])
    .map((file) => normalizeRiskPathToken(file?.path))
    .filter(Boolean);
  const allScopeTokens = [...new Set([...paths, ...tokens])].sort(compareCodeUnits);

  const matchedSensitive = paths.filter((p) => isProtectedPath(p, effectiveSensitivePaths));
  if (matchedSensitive.length > 0) {
    signals.push({ code: 'SENSITIVE_PATH', reason: `Caminho sensível autorizado: ${matchedSensitive.join(', ')}.` });
  }
  const matchedManifests = allScopeTokens.filter((p) => manifestOrLockfilePattern.test(p));
  if (matchedManifests.length > 0) {
    signals.push({ code: 'MANIFEST_OR_LOCKFILE', reason: `Manifesto ou lockfile de dependências no escopo: ${matchedManifests.join(', ')}.` });
  }
  const matchedGovernance = allScopeTokens.filter((p) => governancePathPattern.test(p));
  if (matchedGovernance.length > 0) {
    signals.push({ code: 'ARCHITECTURE_OR_HARNESS_GOVERNANCE', reason: `Governança de arquitetura ou harness no escopo: ${matchedGovernance.join(', ')}.` });
  }
  if (contractTextFields(data).some(({ text }) => acRetirementDirectivePattern.test(text))) {
    signals.push({ code: 'TEST_RETIREMENT_OR_REMOVAL', reason: 'Aposentadoria de cenário AC-* detectada no contrato.' });
  }
  const fanoutLimit = Number.isInteger(maxNormalAuthorizedFiles) && maxNormalAuthorizedFiles > 0 ? maxNormalAuthorizedFiles : 10;
  if (paths.length > fanoutLimit) {
    signals.push({ code: 'HIGH_FANOUT_SCOPE', reason: `Escopo de alto fan-out: ${paths.length} arquivos autorizados (limite normal: ${fanoutLimit}).` });
  }
  return signals.sort((a, b) => compareCodeUnits(a.code, b.code) || compareCodeUnits(a.reason, b.reason));
}

/**
 * Risco efetivo (`max(declarado, inferido)`) a partir dos dados JSON:
 * `risk` declarado + sinais determinísticos sobre `authorizedFiles`/textos.
 * @param {{
 *   data: any,
 *   authorizedPaths?: Iterable<string>,
 *   repositoryRoot?: string | null,
 *   sensitivePaths?: string[] | null,
 *   maxNormalAuthorizedFiles?: number,
 * }} options
 * @returns {{ risk: 'normal' | 'high', declaredRisk: 'normal' | 'high', inferredRisk: 'normal' | 'high', elevated: boolean, signals: Array<{ code: string, reason: string }>, error: null }}
 */
export function evaluateEffectiveContractRisk(options) {
  const { data, authorizedPaths, repositoryRoot = null, sensitivePaths = null, maxNormalAuthorizedFiles = 10 } = options;
  const declaredRisk = data?.risk === 'high' ? 'high' : 'normal';
  const projectConfig = repositoryRoot ? loadProjectConfig(repositoryRoot) : null;
  const effectiveSensitivePaths = Array.isArray(sensitivePaths)
    ? sensitivePaths
    : (projectConfig?.sensitivePaths ?? []);
  const paths = authorizedPaths !== undefined
    ? [...new Set([...authorizedPaths].map(normalizeRiskPathToken).filter(Boolean))].sort(compareCodeUnits)
    : authorizedPathsFromData(
      data,
      repositoryRoot ? resolveSourceRoots(repositoryRoot) : ['src', 'app', 'lib'],
      repositoryRoot,
      projectConfig?.protectedPaths ?? [],
    ).authorizedPaths;
  const signals = collectInferredRiskSignals({
    data, paths, effectiveSensitivePaths, maxNormalAuthorizedFiles,
  });
  const inferredRisk = signals.length > 0 ? 'high' : 'normal';
  const risk = declaredRisk === 'high' || inferredRisk === 'high' ? 'high' : 'normal';
  return {
    risk,
    declaredRisk,
    inferredRisk,
    elevated: declaredRisk !== 'high' && risk === 'high',
    signals,
    error: null,
  };
}

/**
 * @param {{
 *   stampPath: string,
 *   contractData: any,
 *   sourceRoots: Iterable<string>,
 *   authorizedPaths: Iterable<string>,
 *   baseCommitSha?: string | null,
 *   repositoryRoot?: string | null | undefined,
 *   risk?: 'normal' | 'high' | null,
 * }} options
 */
export async function writeContractVerificationStamp({
  stampPath,
  contractData,
  sourceRoots,
  authorizedPaths,
  baseCommitSha = null,
  repositoryRoot = undefined,
  risk = null,
}) {
  const normalizedBaseSha = typeof baseCommitSha === 'string' && gitShaPattern.test(baseCommitSha.trim())
    ? baseCommitSha.trim()
    : null;
  const normalizedPaths = [...authorizedPaths];
  const resolvedRisk = risk === 'normal' || risk === 'high'
    ? risk
    : evaluateEffectiveContractRisk({
      data: contractData,
      authorizedPaths: normalizedPaths,
      repositoryRoot: repositoryRoot ?? null,
    }).risk;
  const semanticDigest = computeContractSemanticDigest(contractData);
  const payload = `${JSON.stringify({
    schema: CONTRACT_STAMP_SCHEMA,
    contractSemanticDigest: semanticDigest,
    contractDigest: semanticDigest,
    sourceRoots: [...sourceRoots],
    authorizedPaths: normalizedPaths,
    scenarioIds: scenarioIdsFromData(contractData),
    risk: resolvedRisk,
    architectureDigest: repositoryRoot ? computeArchitectureDigest(repositoryRoot) : null,
    baseCommitSha: normalizedBaseSha,
  }, null, 2)}\n`;
  await writeFileAtomicSafe(stampPath, payload, { repositoryRoot, unsafeError: 'unsafe_contract_stamp_symlink' });
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function clearContractVerificationStamp(stampPath, { repositoryRoot = undefined } = {}) {
  removeSafePath(stampPath, { repositoryRoot, throwOnUnsafe: false });
}

function resolveValidStampDigest(parsed) {
  const semantic = parsed?.contractSemanticDigest;
  if (typeof semantic !== 'string' || !sha256HexPattern.test(semantic)) return null;
  if (parsed.contractDigest !== undefined && parsed.contractDigest !== semantic) return null;
  return semantic;
}

function isValidContractStamp(parsed) {
  if (parsed?.schema !== CONTRACT_STAMP_SCHEMA || !resolveValidStampDigest(parsed)) return false;
  const ids = parsed.scenarioIds;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) return false;
  if (![undefined, 'normal', 'high'].includes(parsed.risk)) return false;
  const arch = parsed.architectureDigest;
  return arch === undefined || arch === null || sha256HexPattern.test(arch);
}

function stampContextError(stamp, repositoryRoot, sourceRoots) {
  if (stamp.architectureDigest && stamp.architectureDigest !== computeArchitectureDigest(repositoryRoot)) {
    return `ARCHITECTURE.md mudou após a validação do contrato; rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`;
  }
  return sameRoots(stamp.sourceRoots, resolveSourceRoots(repositoryRoot, sourceRoots))
    ? null
    : `Raízes de produto mudaram desde a validação do contrato; rode ${aegisCommand} verify-contract novamente.`;
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function readContractVerificationStamp(stampPath, { repositoryRoot = undefined } = {}) {
  const readRes = readSafeJson(stampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (readRes.status !== 'OK') return null;
  const parsed = readRes.value;
  if (!isValidContractStamp(parsed)) return null;
  return parsed;
}

const reviewStampVerdicts = new Set(['PASS', 'SKIP']);
const reviewDigestPattern = /^[0-9a-f]{64}$/iu;

/** Erro do gate de reviewer independente; só risco alto exige identidade configurada + digest. */
export function independentReviewError({ repositoryRoot, risk, verdict, reviewerId = null, reviewDigest = null }) {
  if (risk !== 'high') return null;
  if (verdict === 'SKIP') return `Contrato de risco alto não aceita SKIP: registre a auditoria S4.1 com ${aegisCommand} record-review PASS.`;
  const configured = loadProjectConfig(repositoryRoot).independentReviewerId;
  if (!configured) return 'Contrato de risco alto exige reviewer independente: configure independentReviewerId em .harness/config/project.json.';
  if (reviewerId !== configured) return `Contrato de risco alto exige o reviewer configurado (${configured}): registre com --reviewer ${configured}.`;
  if (!reviewDigestPattern.test(reviewDigest ?? '')) return 'Contrato de risco alto exige --review-digest <sha256 da revisão> (só o digest, sem saída bruta).';
  return null;
}

/**
 * @param {{
 *   stampPath: string,
 *   contractData: any,
 *   verdict: string,
 *   reviewerId?: string | null,
 *   reviewDigest?: string | null,
 *   repositoryRoot?: string | null | undefined,
 * }} options
 */
export async function writeReviewStamp({
  stampPath,
  contractData,
  verdict,
  reviewerId = null,
  reviewDigest = null,
  repositoryRoot = undefined,
}) {
  if (!reviewStampVerdicts.has(verdict)) throw new Error('invalid_review_verdict');
  if (reviewDigest !== null && !reviewDigestPattern.test(reviewDigest)) throw new Error('invalid_review_digest');
  const semanticDigest = computeContractSemanticDigest(contractData);
  const payload = `${JSON.stringify({
    schema: REVIEW_STAMP_SCHEMA,
    verdict,
    contractSemanticDigest: semanticDigest,
    contractDigest: semanticDigest,
    ...(reviewerId ? { reviewerId } : {}),
    ...(reviewDigest ? { reviewDigest: reviewDigest.toLowerCase() } : {}),
  }, null, 2)}\n`;
  await writeFileAtomicSafe(stampPath, payload, { repositoryRoot, unsafeError: 'unsafe_review_stamp_symlink' });
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function readReviewStamp(stampPath, { repositoryRoot = undefined } = {}) {
  const readRes = readSafeJson(stampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (readRes.status !== 'OK') return null;
  const parsed = readRes.value;
  if (parsed?.schema !== REVIEW_STAMP_SCHEMA
    || !reviewStampVerdicts.has(parsed.verdict)
    || !resolveValidStampDigest(parsed)
    || (parsed.reviewerId !== undefined && typeof parsed.reviewerId !== 'string')
    || (parsed.reviewDigest !== undefined && !reviewDigestPattern.test(parsed.reviewDigest))) {
    return null;
  }
  return parsed;
}

function buildInvalidOrMissingReviewFailure(risk, rawStatus) {
  const required = risk === 'high';
  if (rawStatus !== 'MISSING') {
    const recoveryHint = required
      ? `re-registre com ${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256>`
      : `substitua com ${aegisCommand} record-review PASS ou remova .harness/runtime/contract-review.json residual`;
    return {
      ok: false,
      required,
      status: /** @type {'INVALID'} */ ('INVALID'),
      reason: `Carimbo S4.1 em .harness/runtime/contract-review.json inválido, malformado ou inseguro; ${recoveryHint}.`,
      stamp: null,
    };
  }
  return {
    ok: false,
    required: true,
    status: /** @type {'UNVERIFIED'} */ ('UNVERIFIED'),
    reason: `Auditoria S4.1 ainda não registrada para este contrato de risco alto (carimbo ausente); ${buildContractSealFlow()}.`,
    stamp: null,
  };
}

function validatePresentReviewStamp({ stamp, repositoryRoot, risk, contractData }) {
  const required = risk === 'high';
  const reviewerError = independentReviewError({
    repositoryRoot,
    risk,
    verdict: stamp.verdict,
    reviewerId: stamp.reviewerId ?? null,
    reviewDigest: stamp.reviewDigest ?? null,
  });
  if (reviewerError) {
    return { ok: false, required, status: /** @type {'INVALID'} */ ('INVALID'), reason: reviewerError, stamp: null };
  }
  if (resolveValidStampDigest(stamp) !== computeContractSemanticDigest(contractData)) {
    return {
      ok: false,
      required,
      status: /** @type {'STALE'} */ ('STALE'),
      reason: `Carimbo de revisão defasado: contrato mudou após a auditoria S4.1; reaudite o delta e valide o contrato: ${buildContractSealFlow()}.`,
      stamp: null,
    };
  }
  return { ok: true, required, status: /** @type {'ATTESTED'} */ ('ATTESTED'), reason: null, stamp };
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 * }} options
 */
export function validateReviewStamp({ repositoryRoot, contractPath, stampPath = null }) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return {
      ok: false,
      required: false,
      status: /** @type {'UNVERIFIED'} */ ('UNVERIFIED'),
      reason: `Sem contrato ativo; escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide o contrato: ${buildContractSealFlow()}.`,
      stamp: null,
    };
  }
  if (contractRead.status !== 'OK') {
    return {
      ok: false,
      required: true,
      status: /** @type {'INVALID'} */ ('INVALID'),
      code: contractRead.status === 'MD_ONLY' ? 'CONTRACT_MD_ONLY' : 'CONTRACT_INVALID',
      reason: contractReadFailureReason(contractRead),
      stamp: null,
    };
  }

  const effectiveRisk = evaluateEffectiveContractRisk({ data: contractRead.data, repositoryRoot }).risk;
  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-review.json');
  const rawRead = readSafeJson(resolvedStampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (rawRead.status === 'MISSING' && effectiveRisk === 'normal') {
    return { ok: true, required: false, status: /** @type {'NOT_REQUIRED'} */ ('NOT_REQUIRED'), reason: null, stamp: null };
  }

  const stamp = readReviewStamp(resolvedStampPath, { repositoryRoot });
  if (!stamp) return buildInvalidOrMissingReviewFailure(effectiveRisk, rawRead.status);
  return validatePresentReviewStamp({ stamp, repositoryRoot, risk: effectiveRisk, contractData: contractRead.data });
}

/** @returns {{ ok: boolean, baseCommitSha: string | null, reason: string | null }} */
function validateBaseCommitAncestry(repositoryRoot, rawBaseCommitSha, timeoutMs = defaultGitTimeoutMs) {
  if (typeof rawBaseCommitSha !== 'string' || !rawBaseCommitSha.trim()) {
    return { ok: true, baseCommitSha: null, reason: null };
  }
  const sha = rawBaseCommitSha.trim();
  if (!gitShaPattern.test(sha)) {
    return {
      ok: false,
      baseCommitSha: null,
      reason: `Selo contract-verified.json contém baseCommitSha inválido; rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`,
    };
  }
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], {
      cwd: repositoryRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: buildSanitizedGitEnv(),
    });
  } catch {
    return {
      ok: false,
      baseCommitSha: null,
      reason: `Commit base ${sha.slice(0, 12)} não é mais ancestral de HEAD (amend/rebase detectado); rode ${aegisCommand} brief e ${aegisCommand} verify-contract novamente.`,
    };
  }
  return { ok: true, baseCommitSha: sha, reason: null };
}

function resolveValidatedStampRisk(stamp, contractData, repositoryRoot) {
  const effectiveRisk = evaluateEffectiveContractRisk({
    data: contractData,
    authorizedPaths: Array.isArray(stamp.authorizedPaths) ? stamp.authorizedPaths : undefined,
    repositoryRoot,
  }).risk;
  if (stamp.risk === 'high' || effectiveRisk === 'high') return 'high';
  return stamp.risk ?? effectiveRisk;
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 *   sourceRoots?: string[] | null,
 *   timeoutMs?: number,
 * }} options
 */
export function validateContractStamp({ repositoryRoot, contractPath, stampPath = null, sourceRoots = null, timeoutMs = defaultGitTimeoutMs }) {
  /** @param {string} reason @param {string | null} [code] */
  const fail = (reason, code = null) => ({
    ok: false,
    reason,
    code,
    stamp: null,
    contractText: null,
    contractData: null,
    contractSemanticDigest: null,
    baseCommitSha: null,
    risk: /** @type {string} */ ('normal'),
  });
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return fail(`Sem contrato ativo; escreva .harness/runtime/decision.json compacto, rode ${aegisCommand} apply e valide via ${aegisCommand} verify-contract.`, 'CONTRACT_MISSING');
  }
  if (contractRead.status !== 'OK') {
    return fail(contractReadFailureReason(contractRead), contractRead.status === 'MD_ONLY' ? 'CONTRACT_MD_ONLY' : 'CONTRACT_INVALID');
  }

  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'contract-verified.json');
  const stamp = readContractVerificationStamp(resolvedStampPath, { repositoryRoot });
  if (!stamp) {
    return fail(`contrato ainda não foi validado (selo ausente ou inválido); rode ${aegisCommand} verify-contract antes de editar ou checar arquivos de produto.`);
  }

  const semanticDigest = computeContractSemanticDigest(contractRead.data);
  if (resolveValidStampDigest(stamp) !== semanticDigest) {
    return fail(`contract.json foi alterado após validação; rode ${aegisCommand} verify-contract novamente.`);
  }
  const contextError = stampContextError(stamp, repositoryRoot, sourceRoots);
  if (contextError) return fail(contextError);

  const ancestry = validateBaseCommitAncestry(repositoryRoot, stamp.baseCommitSha, timeoutMs);
  if (!ancestry.ok) return fail(ancestry.reason ?? '');

  return {
    ok: true,
    reason: null,
    code: null,
    stamp,
    contractText: contractRead.text,
    contractData: contractRead.data,
    contractSemanticDigest: semanticDigest,
    baseCommitSha: ancestry.baseCommitSha,
    risk: resolveValidatedStampRisk(stamp, contractRead.data, repositoryRoot),
  };
}

/**
 * @param {{ repositoryRoot: string, contractPath: string, stampPath?: string | null | undefined, baseCommitSha?: string | null | undefined }} options
 * @returns {string[]}
 */
export function validateContractContinuity({ repositoryRoot, contractPath, stampPath = null, baseCommitSha = null }) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  const stamp = readContractVerificationStamp(
    stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'),
    { repositoryRoot },
  );
  if (contractRead.status !== 'OK' || !Array.isArray(stamp?.scenarioIds)) return [];
  if (stamp.baseCommitSha && baseCommitSha && stamp.baseCommitSha !== baseCommitSha) return [];
  const currentIds = new Set(scenarioIdsFromData(contractRead.data));
  const retiredIds = new Set(contractTextFields(contractRead.data)
    .flatMap(({ text }) => [...text.matchAll(/\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/giu)])
    .map((m) => (m[1] ?? '').toUpperCase()));
  const removed = stamp.scenarioIds.filter((id) => !currentIds.has(id) && !retiredIds.has(id));
  return removed.length === 0 ? [] : [
    `Continuidade do contrato: ${removed.join(', ')} removido(s) do contrato selado sem aposentadoria explícita; restaure o cenário ou declare em decisions: "Aposenta ${removed[0]}: <motivo>".`,
  ];
}

function assertInsideRepo(repositoryRoot, relPath) {
  const checked = resolveSafePathInRoot(relPath, repositoryRoot);
  return checked.ok ? checked.canonicalPath : null;
}

function listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths = []) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      const rel = relative(repositoryRoot, full).replaceAll(sep, '/');
      if (isProtectedPath(rel, protectedPaths)) continue;
      if (e.isDirectory()) { if (!ignoredScanDirs.has(e.name)) walk(full); }
      else if (e.isFile() && isProductTestPath(rel)) out.push(rel);
    }
  };
  for (const root of sourceRoots) walk(resolve(repositoryRoot, root));
  return out.sort();
}

function collectMissingTestWarnings(repositoryRoot, authorizedPaths, sourceRoots, protectedPaths) {
  const out = [];
  const execProd = authorizedPaths.filter((p) => executableCodeExtensionPattern.test(p) && !isProductTestPath(p));
  if (execProd.length === 0 || authorizedPaths.some(isProductTestPath)) return out;
  const existingTests = listProductTestPaths(repositoryRoot, sourceRoots, protectedPaths);
  if (existingTests.length === 0) return out;

  const stems = new Set(execProd.flatMap((p) => {
    const stem = basename(p, extname(p)).toLowerCase();
    const parent = basename(dirname(p)).toLowerCase();
    return parent && parent !== '.' ? [stem, `${parent}.${stem}`] : [stem];
  }));
  const related = existingTests.filter((tp) => !isPathCovered(tp, authorizedPaths)
    && stems.has((extractTestFileStem(tp) ?? '').toLowerCase()));
  if (related.length > 0) {
    out.push(`Teste(s) relacionado(s) fora do diretório de produção não listado(s) em authorizedFiles: ${related.slice(0, 4).map((p) => `\`${p}\``).join(', ')} — inclua em authorizedFiles para evitar bloqueio no guard-path.`);
  } else if (existingTests.every((tp) => separateTestDirPattern.test(tp))) {
    out.push('Nenhum arquivo de teste listado em authorizedFiles; este repositório concentra testes em diretório separado (fora da cobertura automática de testes companheiros) — inclua o arquivo *.test.* alvo para evitar bloqueio no guard-path.');
  }
  return out;
}

/** @param {string} code @param {string} message @param {string} contractPath @param {string | null} [jsonPath] @param {any[] | null} [diagnostics] */
function makeEarlyContractFailure(code, message, contractPath, jsonPath = null, diagnostics = null) {
  const diags = diagnostics ?? [buildContractDiagnostic(code, { message, evidence: { file: contractPath } })];
  return {
    ok: false,
    failureCode: code,
    errors: diags.map((d) => d.message),
    diagnostics: diags,
    warnings: [],
    authorizedPaths: [],
    authorizedPathLineCounts: {},
    scenarioCount: 0,
    risk: null,
    declaredRisk: null,
    inferredRisk: null,
    riskSignals: [],
    contractText: '',
    contractData: null,
    contractSemanticDigest: null,
    sourceRoots: [],
    workspaceFreshness: 'NO_CONTRACT',
    contractJsonPath: jsonPath,
  };
}

/** @param {string} contractPath @param {string} repositoryRoot @returns {{ ok: true, data: any, markdown: string, jsonPath: string | null } | { ok: false, earlyResult: ReturnType<typeof makeEarlyContractFailure> }} */
function readContractInputForVerification(contractPath, repositoryRoot) {
  const source = readContractJsonSource(contractPath, { repositoryRoot });
  if (source.status === 'OK') return { ok: true, data: source.data, markdown: source.markdown ?? '', jsonPath: source.jsonPath };
  if (source.status === 'MISSING') {
    return { ok: false, earlyResult: makeEarlyContractFailure('CONTRACT_MISSING', `Contrato não encontrado em ${source.jsonPath ?? contractPath}`, contractPath, source.jsonPath) };
  }
  if (source.status === 'MD_ONLY') {
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure(
        'CONTRACT_MD_ONLY',
        `contract.md sem contract.json não é contrato (render somente leitura); escreva .harness/runtime/decision.json compacto e rode ${aegisCommand} apply.`,
        contractPath,
        source.jsonPath,
      ),
    };
  }
  if (source.status === 'UNSUPPORTED') {
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure(
        'CONTRACT_INVALID',
        'Contrato deve ser JSON (.json); Markdown é só o render somente leitura de contract.json.',
        contractPath,
        null,
      ),
    };
  }
  if (source.status === 'INVALID') {
    const diagnostics = Array.isArray(source.diagnostics) ? source.diagnostics : [];
    return {
      ok: false,
      earlyResult: makeEarlyContractFailure(diagnostics[0]?.code ?? 'CONTRACT_INVALID', '', contractPath, source.jsonPath, diagnostics),
    };
  }
  return { ok: false, earlyResult: makeEarlyContractFailure('CONTRACT_UNSAFE', 'Contrato não pode ser symlink ou não-arquivo.', contractPath, source.jsonPath) };
}

function validatePendingMarkers(fields, diagnostics) {
  for (const { field, text } of fields) {
    if (!hasPendingMarker(text)) continue;
    const token = text.trim().slice(0, 80);
    diagnostics.push(buildContractDiagnostic('CONTRACT_PENDING_MARKER', {
      message: `Marcador pendente em ${field}: "${token}" (campo: ${field})`,
      evidence: { field, source: 'contract.json', token },
    }));
  }
}

function validateAuthorizedFileBoundary(file, index, repositoryRoot, effectiveRoots, protectedPaths, diagnostics) {
  const field = `/authorizedFiles/${index}/path`;
  const candidate = String(file?.path ?? '');
  const evidence = { field, source: 'contract.json', token: candidate };
  if (forbiddenPathPattern.test(candidate)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
      message: `Violação de fronteira em authorizedFiles: "${candidate}" (campo: ${field})`,
      evidence,
    }));
    return;
  }
  if (candidate.endsWith('/')) {
    const normalizedDir = normalizeRepoRelativePath(repositoryRoot, candidate.slice(0, -1));
    if (!normalizedDir || !isEditableProductPath(normalizedDir, effectiveRoots, protectedPaths)) {
      diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
        message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) em authorizedFiles: "${candidate}" (campo: ${field})`,
        evidence,
      }));
    } else {
      diagnostics.push(buildContractDiagnostic('CONTRACT_GENERIC_DIRECTORY', {
        message: `Diretório genérico não permitido em authorizedFiles (liste arquivos específicos em ${sourceRootsLabel(effectiveRoots)}): "${candidate}" (campo: ${field})`,
        evidence,
      }));
    }
    return;
  }
  const normalized = normalizeRepoRelativePath(repositoryRoot, candidate);
  if (!normalized || !isEditableProductPath(normalized, effectiveRoots, protectedPaths) || effectiveRoots.includes(normalized)) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_OUTSIDE_BOUNDARY', {
      message: `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) em authorizedFiles: "${candidate}" (campo: ${field})`,
      evidence,
    }));
  }
}

function validateSymbolInWholeFile({ repositoryRoot, refPath, absPath, text, field, match, fileTextCache, symbolCache }) {
  const symMatch = text.slice(0, match.index).match(symbolBeforeRefPattern);
  if (!symMatch) return null;
  const symbolName = symMatch[1];
  if (!fileTextCache.has(refPath)) {
    const readRes = readSafeUtf8Text(absPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    if (readRes.status !== 'OK' || readRes.text === null) {
      return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
        message: `Referência aponta para symlink ou não-arquivo em ${field}: ${refPath} (campo: ${field})`,
        evidence: { file: refPath, field, source: 'contract.json', token: refPath },
      });
    }
    fileTextCache.set(refPath, readRes.text);
  }
  const fileText = fileTextCache.get(refPath);
  const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbolName)}(?![A-Za-z0-9_$])`, 'u');
  if (symRe.test(fileText)) return null;

  if (!symbolCache.has(refPath)) {
    symbolCache.set(refPath, extractFileSymbols(refPath, fileText));
  }
  if (symbolCache.get(refPath).some((s) => s.name === symbolName)) return null;
  return buildContractDiagnostic('CONTRACT_SYMBOL_NOT_FOUND', {
    message: `Símbolo '${symbolName}' não encontrado em ${refPath} (${field}) (campo: ${field})`,
    evidence: { file: refPath, field, source: 'contract.json', symbol: symbolName, token: symbolName },
  });
}

function validateDirectoryRef(refPath, ctx) {
  const absDir = assertInsideRepo(ctx.repositoryRoot, refPath);
  if (!absDir) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Caminho inválido fora do repositório em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  if (!existsSync(absDir) && !ctx.fieldIsNew) {
    return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
      message: `Diretório inexistente citado em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  return null;
}

function validateExistingFileRef(refPath, absPath, match, ctx) {
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message: `Referência aponta para symlink ou não-arquivo em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  return validateSymbolInWholeFile({
    repositoryRoot: ctx.repositoryRoot,
    refPath,
    absPath,
    text: ctx.text,
    field: ctx.field,
    match,
    fileTextCache: ctx.fileTextCache,
    symbolCache: ctx.symbolCache,
  });
}

function validateSingleFileRef(match, ctx) {
  const refPath = (match[1] ?? '').replace(/[.,;:!?)]+$/u, '');
  if (!refPath || ctx.bareRootSet.has(refPath)) return null;
  if (refPath.endsWith('/')) return validateDirectoryRef(refPath, ctx);

  const resolved = resolveSafePathInRoot(refPath, ctx.repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    const message = resolved.reason === 'symlink_leaf' || resolved.reason === 'symlink_ancestor'
      ? `Referência aponta para symlink ou não-arquivo em ${ctx.field}: ${refPath} (campo: ${ctx.field})`
      : `Caminho inválido fora do repositório em ${ctx.field}: ${refPath} (campo: ${ctx.field})`;
    return buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
      message,
      evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
    });
  }
  const absPath = resolved.canonicalPath;
  if (!existsSync(absPath)) {
    if (!ctx.fieldIsNew && !ctx.newPathSet.has(refPath)) {
      return buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
        message: `Arquivo inexistente sem marcação [novo] em ${ctx.field}: ${refPath} (campo: ${ctx.field})`,
        evidence: { file: refPath, field: ctx.field, source: 'contract.json', token: refPath },
      });
    }
    return null;
  }
  return validateExistingFileRef(refPath, absPath, match, ctx);
}

function buildRootPrefixAlternation(roots) {
  return [...new Set(roots.filter(Boolean))].map(escapeRegex).join('|');
}

function validateTextFieldFileRefs({ repositoryRoot, fields, effectiveRoots, newPaths }) {
  const diagnostics = [];
  const newPathSet = new Set(newPaths);
  const fileTextCache = new Map();
  const symbolCache = new Map();
  const refRoots = [...new Set([...effectiveRoots.filter((r) => r !== '.'), 'src', 'app', 'lib'])];
  const refRootAlt = buildRootPrefixAlternation(refRoots);
  const rootFileAlt = effectiveRoots.includes('.') ? '|(?:[A-Za-z0-9_-]+\\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9]+)+' : '';
  const srcRefPattern = new RegExp(`(?<![A-Za-z0-9_./-])((?:${refRootAlt})\\/[A-Za-z0-9_./-]+${rootFileAlt})(?::L?\\d+(?:-L?\\d+)?)?`, 'gu');
  const bareRootSet = new Set(refRoots.map((r) => `${r}/`));

  for (const { field, text, outOfScope, authorizedFile } of fields) {
    if (outOfScope || authorizedFile) continue;
    const ctx = {
      repositoryRoot, text, field, fieldIsNew: newFileHintPattern.test(text), bareRootSet, newPathSet, fileTextCache, symbolCache,
    };
    for (const match of text.matchAll(srcRefPattern)) {
      const diag = validateSingleFileRef(match, ctx);
      if (diag) diagnostics.push(diag);
    }
  }
  return diagnostics;
}

function validateAuthorizedFileRefs({ repositoryRoot, data }) {
  const diagnostics = [];
  const warnings = [];
  (Array.isArray(data?.authorizedFiles) ? data.authorizedFiles : []).forEach((file, index) => {
    const field = `/authorizedFiles/${index}/path`;
    const candidate = String(file?.path ?? '');
    if (!candidate || candidate.endsWith('/') || forbiddenPathPattern.test(candidate)) return;
    const normalized = normalizeRepoRelativePath(repositoryRoot, candidate);
    if (!normalized) return;
    const resolved = resolveSafePathInRoot(normalized, repositoryRoot);
    if (!resolved.ok || !resolved.canonicalPath) {
      diagnostics.push(buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
        message: `Referência aponta para symlink ou não-arquivo em ${field}: ${normalized} (campo: ${field})`,
        evidence: { file: normalized, field, source: 'contract.json', token: normalized },
      }));
      return;
    }
    if (!existsSync(resolved.canonicalPath)) {
      if (file?.isNew !== true) {
        diagnostics.push(buildContractDiagnostic('CONTRACT_MISSING_FILE_REF', {
          message: `Arquivo inexistente sem marcação ":novo" em ${field}: ${normalized} (campo: ${field})`,
          evidence: { file: normalized, field, source: 'contract.json', token: normalized },
        }));
      }
      return;
    }
    const stats = lstatSync(resolved.canonicalPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      diagnostics.push(buildContractDiagnostic('CONTRACT_UNSAFE_FILE_REF', {
        message: `Referência aponta para symlink ou não-arquivo em ${field}: ${normalized} (campo: ${field})`,
        evidence: { file: normalized, field, source: 'contract.json', token: normalized },
      }));
      return;
    }
    if (file?.isNew === true) {
      warnings.push(`Arquivo marcado como novo em authorizedFiles já existe no disco: \`${normalized}\` (remova ":novo" se for edição ou verifique para não sobrescrever).`);
    }
  });
  return { diagnostics, warnings };
}

function collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths) {
  const counts = {};
  for (const relPath of authorizedPaths) {
    const readRes = readSafeUtf8Text(relPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    counts[relPath] = readRes.status === 'OK' && readRes.text !== null
      ? readRes.text.split('\n').length
      : null;
  }
  return counts;
}

function collectArchitectureRuleDiagnostics(repositoryRoot, fields) {
  const archRules = loadArchitectureRulesOrNull(repositoryRoot);
  if (archRules === null) {
    return [buildContractDiagnostic('CONTRACT_ARCHITECTURE_VIOLATION', {
      message: 'ARCHITECTURE.md inválido, symlink ou acima do limite seguro.',
      evidence: { file: 'ARCHITECTURE.md' },
    })];
  }
  const violations = findContractArchitectureViolationDetails(
    archRules,
    fields.map(({ field, text, outOfScope }) => ({ text, location: field, outOfScope })),
  );
  return violations.map((violation) => buildContractDiagnostic('CONTRACT_ARCHITECTURE_VIOLATION', {
    message: violation.message,
    evidence: {
      file: 'ARCHITECTURE.md',
      field: violation.location,
      source: 'contract.json',
      token: violation.token,
    },
  }));
}

/**
 * Verificação mecânica do contrato JSON (0 tokens), só a partir dos dados:
 * - schema estrito + cenários AC-* (parseContractJson);
 * - zero marcadores pendentes nos campos de texto;
 * - fronteira unificada com guard-path e check sobre `authorizedFiles`;
 * - existência física de arquivos autorizados/citados e símbolos
 *   (salvo skipFileLineChecks); risco efetivo e regras [hard].
 * O render Markdown é devolvido como evidência, nunca parseado.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   expectedSnapshotDigest?: string | null,
 *   sourceRoots?: string[] | null,
 *   skipFileLineChecks?: boolean,
 * }} options
 */
export function verifyContract({
  repositoryRoot,
  contractPath,
  expectedSnapshotDigest = null,
  sourceRoots = null,
  skipFileLineChecks = false,
}) {
  const input = readContractInputForVerification(contractPath, repositoryRoot);
  if (!input.ok) return input.earlyResult;

  const { data, markdown, jsonPath } = input;
  const diagnostics = [];
  const warnings = [];
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const fields = contractTextFields(data);

  validatePendingMarkers(fields, diagnostics);
  data.authorizedFiles.forEach((file, index) => {
    validateAuthorizedFileBoundary(file, index, repositoryRoot, effectiveRoots, protectedPaths, diagnostics);
  });

  const { authorizedPaths, newPaths } = authorizedPathsFromData(data, effectiveRoots, repositoryRoot, protectedPaths);
  if (authorizedPaths.length === 0) {
    diagnostics.push(buildContractDiagnostic('CONTRACT_EMPTY_FILES', {
      message: `authorizedFiles não declara nenhum caminho autorizado dentro da fronteira (${sourceRootsLabel(effectiveRoots)}). (campo: /authorizedFiles)`,
      evidence: { field: '/authorizedFiles', source: 'contract.json' },
    }));
  }

  if (!skipFileLineChecks) {
    const authorizedRefs = validateAuthorizedFileRefs({ repositoryRoot, data });
    diagnostics.push(...authorizedRefs.diagnostics);
    warnings.push(...authorizedRefs.warnings);
    diagnostics.push(...validateTextFieldFileRefs({ repositoryRoot, fields, effectiveRoots, newPaths }));
    warnings.push(...collectMissingTestWarnings(repositoryRoot, authorizedPaths, effectiveRoots, protectedPaths));
  }

  const riskEval = evaluateEffectiveContractRisk({
    data,
    authorizedPaths,
    repositoryRoot,
    sensitivePaths: projectConfig.sensitivePaths,
  });
  if (riskEval.elevated) {
    const signalCodes = riskEval.signals.map((signal) => signal.code).join(', ');
    warnings.push(`Risco efetivo elevado automaticamente de normal para high por sinais determinísticos (${signalCodes}); revisão independente S4.1 obrigatória.`);
  }
  diagnostics.push(...collectArchitectureRuleDiagnostics(repositoryRoot, fields));

  const freshness = inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest);
  if (freshness.workspaceFreshness === 'CHANGED_SINCE_BASELINE') {
    warnings.push(`Código de produto foi alterado desde o último ${aegisCommand} brief; rode ${aegisCommand} brief novamente se o contexto ficou defasado.`);
  }

  return {
    ok: diagnostics.length === 0,
    failureCode: diagnostics[0]?.code ?? null,
    errors: diagnostics.map((d) => d.message),
    diagnostics,
    warnings,
    authorizedPaths,
    authorizedPathLineCounts: collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths),
    scenarioCount: data.scenarios.length,
    risk: riskEval.risk,
    declaredRisk: riskEval.declaredRisk,
    inferredRisk: riskEval.inferredRisk,
    riskSignals: riskEval.signals,
    contractText: markdown,
    contractData: data,
    contractSemanticDigest: computeContractSemanticDigest(data),
    sourceRoots: effectiveRoots,
    workspaceFreshness: freshness.workspaceFreshness,
    contractJsonPath: jsonPath,
  };
}

const architectureErrorPattern = /^(?:Violação de [A-Z0-9_-]+ em |ARCHITECTURE\.md inválido)/u;

function classifyFromDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  if (diagnostics.some((d) => d?.code === 'CONTRACT_ARCHITECTURE_VIOLATION')) {
    return 'CONTRACT_ARCHITECTURE_VIOLATION';
  }
  const firstCode = diagnostics[0]?.code;
  return typeof firstCode === 'string' && firstCode.length > 0 ? firstCode : null;
}

/**
 * @param {any} result
 * @param {string | null} [explicitCode]
 */
function classifyContractFailureCode(result, explicitCode = null) {
  const candidate = explicitCode ?? result?.failureCode ?? null;
  if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  const fromDiag = classifyFromDiagnostics(result?.diagnostics);
  if (fromDiag) return fromDiag;
  const errors = normalizeArray(result?.errors);
  if (errors.some((e) => typeof e === 'string' && architectureErrorPattern.test(e))) {
    return 'CONTRACT_ARCHITECTURE_VIOLATION';
  }
  return 'CONTRACT_INVALID';
}

function resolveOutcomeCode(result, dryRun, code) {
  if (result?.ok) return dryRun ? 'CONTRACT_DRY_RUN_PASS' : 'CONTRACT_VERIFIED';
  return classifyContractFailureCode(result, code);
}

function resolvePrimaryDiagnostic(diagnostics, resolvedCode) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  return diagnostics.find((d) => d?.code === resolvedCode) ?? diagnostics[0] ?? null;
}

function normalizeArray(value) {
  return Array.isArray(value) ? value : [];
}

function resolveOutcomeRiskFields(data) {
  const risk = data.risk ?? null;
  return {
    risk,
    declaredRisk: data.declaredRisk ?? risk,
    inferredRisk: data.inferredRisk ?? null,
    riskSignals: normalizeArray(data.riskSignals),
  };
}

/**
 * Classifica o desfecho determinístico (`code` + `fixHint` + `diagnostics`) de `verify-contract`
 * para saída estruturada (`--json`) e remediação acionável na CLI.
 * @param {{ result?: any, dryRun?: boolean, code?: string | null }} [options]
 */
export function buildVerifyContractOutcome({ result = null, dryRun = false, code = null } = {}) {
  const data = result ?? {};
  const ok = Boolean(data.ok);
  const resolvedCode = resolveOutcomeCode(data, dryRun, code);
  const diagnostics = normalizeArray(data.diagnostics);
  const primaryDiagnostic = ok ? null : resolvePrimaryDiagnostic(diagnostics, resolvedCode);
  return {
    ok,
    dryRun: Boolean(dryRun),
    code: resolvedCode,
    fixHint: ok ? null : resolveContractFixHint(resolvedCode, primaryDiagnostic),
    errors: normalizeArray(data.errors),
    diagnostics,
    warnings: normalizeArray(data.warnings),
    authorizedPaths: normalizeArray(data.authorizedPaths),
    scenarioCount: Number.isInteger(data.scenarioCount) ? data.scenarioCount : 0,
    ...resolveOutcomeRiskFields(data),
    contractSemanticDigest: data.contractSemanticDigest ?? null,
    workspaceFreshness: data.workspaceFreshness ?? null,
  };
}
