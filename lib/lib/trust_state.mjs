import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { computeArchitectureDigest } from './architecture_rules.mjs';
import { compareCodeUnits } from './canonical_json.mjs';
import { hasFreshCheckPassStamp, readFreshScenarioTrace } from './check_stamp.mjs';
import { aegisCommand } from './command_name.mjs';
import {
  computeContractSemanticDigest,
  evaluateEffectiveContractRisk,
  readSafeContractText,
  validateContractStamp,
  validateReviewStamp,
  verifyContractMarkdown,
} from './contract_verifier.mjs';
import { validateDiffReviewStamp } from './diff_review.mjs';
import { resolveHeadTreeSha, runSafeGitCommand } from './git_tree.mjs';
import { CHECK_PASS_STAMP_SCHEMA, CHECK_PASS_VALIDATOR_VERSION } from './protocol_manifest.mjs';
import { isHarnessRuntimePath, parseGitPorcelainZ } from './review_delta.mjs';
import { defaultMaxSafeReadBytes, readSafeJson } from './safe_fs.mjs';
import {
  isEditableProductPath,
  loadProjectConfig,
  normalizeRepoRelativePath,
  resolveRuntimePaths,
  resolveSourceRoots,
} from './workspace_observer.mjs';

export const TRUST_STATE_SCHEMA = 'aegis.trust_state.v1';
export const AUTHORITY_SCOPE_LOCAL = 'LOCAL_NON_DRIFT';

const VALID_MECHANICAL = new Set(['VERIFIED', 'STALE', 'UNVERIFIED', 'INVALID']);
const VALID_ATTESTATION = new Set(['ATTESTED', 'NOT_REQUIRED', 'UNVERIFIED', 'STALE', 'LEGACY_V1', 'INVALID']);
const GIT_TREE_SHA_PATTERN = /^[0-9a-f]{40,64}$/u;

/**
 * Normaliza status de prova mecânica (fail-closed para entradas inválidas).
 * @param {unknown} raw
 * @returns {'VERIFIED' | 'STALE' | 'UNVERIFIED' | 'INVALID'}
 */
function normalizeMechanicalStatus(raw) {
  if (raw === undefined || raw === null) return 'UNVERIFIED';
  if (typeof raw === 'string' && VALID_MECHANICAL.has(raw)) {
    return /** @type {'VERIFIED' | 'STALE' | 'UNVERIFIED' | 'INVALID'} */ (raw);
  }
  return 'INVALID';
}

/**
 * Normaliza status de atestado; atestados nunca podem assumir `VERIFIED` (fail-closed -> `INVALID`).
 * @param {unknown} raw
 * @param {boolean} allowNotRequired
 * @returns {'ATTESTED' | 'NOT_REQUIRED' | 'UNVERIFIED' | 'STALE' | 'LEGACY_V1' | 'INVALID'}
 */
function normalizeAttestationStatus(raw, allowNotRequired) {
  if (raw === undefined || raw === null) return 'UNVERIFIED';
  if (typeof raw !== 'string' || !VALID_ATTESTATION.has(raw)) return 'INVALID';
  if (raw === 'NOT_REQUIRED' && !allowNotRequired) return 'UNVERIFIED';
  return /** @type {'ATTESTED' | 'NOT_REQUIRED' | 'UNVERIFIED' | 'STALE' | 'LEGACY_V1' | 'INVALID'} */ (raw);
}

function isInvalidLike(status) {
  return status === 'INVALID' || status === 'LEGACY_V1';
}

function isAttestationSatisfied(status) {
  return status === 'ATTESTED' || status === 'NOT_REQUIRED';
}

function safeObj(value) {
  return value && typeof value === 'object' ? value : {};
}

function resolveOverallLevel(check, attestations) {
  const all = [check, attestations.contractSeal, attestations.reviewS4_1, attestations.reviewS4_2];
  if (all.some(isInvalidLike)) return 'INVALID';
  if (all.some((status) => status === 'STALE')) return 'STALE';
  const allAttested = [attestations.contractSeal, attestations.reviewS4_1, attestations.reviewS4_2]
    .every(isAttestationSatisfied);
  if (!allAttested) return 'UNVERIFIED';
  return check === 'VERIFIED' ? 'VERIFIED' : 'ATTESTED';
}

/**
 * Deriva o nível global de confiança de forma pura e monotônica:
 * - Atestados (`contractSeal`, `reviewS4_1`, `reviewS4_2`) nunca atingem `VERIFIED` (teto `ATTESTED`).
 * - `overall` nunca é mais otimista que o pior componente obrigatório (`INVALID` < `STALE` < `UNVERIFIED` < `ATTESTED` < `VERIFIED`).
 * - `overall === 'VERIFIED'` exige `check === 'VERIFIED'` e todos os atestados obrigatórios em `ATTESTED`/`NOT_REQUIRED`.
 * @param {{
 *   mechanical?: { check?: unknown } | null,
 *   attestations?: { contractSeal?: unknown, reviewS4_1?: unknown, reviewS4_2?: unknown } | null,
 *   risk?: 'normal' | 'high' | null,
 * } | null | undefined} input
 */
export function deriveOverallTrust(input) {
  const safeInput = safeObj(input);
  const isExplicitNormalRisk = safeInput.risk === 'normal';
  const mech = safeObj(safeInput.mechanical);
  const att = safeObj(safeInput.attestations);

  const check = normalizeMechanicalStatus(mech.check);
  const attestations = {
    contractSeal: normalizeAttestationStatus(att.contractSeal, false),
    reviewS4_1: normalizeAttestationStatus(att.reviewS4_1, isExplicitNormalRisk),
    reviewS4_2: normalizeAttestationStatus(att.reviewS4_2, isExplicitNormalRisk),
  };

  return {
    overall: resolveOverallLevel(check, attestations),
    authorityScope: AUTHORITY_SCOPE_LOCAL,
    mechanical: { check },
    attestations,
  };
}

function classifySealStatus(stampCheck, stampPath) {
  if (stampCheck.ok) return { status: 'ATTESTED', evidence: 'Selo contract-verified.json válido para o digest semântico atual.' };
  if (stampCheck.code === 'CONTRACT_STAMP_VERSION_MISMATCH') {
    return { status: 'LEGACY_V1', evidence: stampCheck.reason ?? 'Selo legado v1 incompatível.' };
  }
  const reason = String(stampCheck.reason ?? '');
  if (/alterado após validação|Raízes de produto mudaram|ARCHITECTURE\.md mudou|ancestral de HEAD/iu.test(reason)) {
    return { status: 'STALE', evidence: reason };
  }
  if (/selo ausente/iu.test(reason) && !existsSync(stampPath)) {
    return { status: 'UNVERIFIED', evidence: 'Contrato ainda sem selo humano (contract-verified.json ausente).' };
  }
  return { status: 'INVALID', evidence: reason || 'Selo contract-verified.json inválido.' };
}

function classifyValidReviewS41(reviewCheck) {
  if (reviewCheck.status === 'NOT_REQUIRED' || !reviewCheck.stamp) {
    return { status: 'NOT_REQUIRED', evidence: 'Revisão S4.1 dispensada em risco normal.' };
  }
  const verdict = reviewCheck.stamp.verdict ?? 'PASS';
  const by = reviewCheck.stamp.reviewerId ? ` por ${reviewCheck.stamp.reviewerId}` : '';
  return { status: 'ATTESTED', evidence: `Revisão S4.1 (${verdict}${by}) válida para o digest atual.` };
}

function classifyReviewS41Status(reviewCheck, reviewStampPath) {
  if (reviewCheck.ok) return classifyValidReviewS41(reviewCheck);
  if (reviewCheck.code === 'CONTRACT_STAMP_VERSION_MISMATCH') {
    return { status: 'LEGACY_V1', evidence: reviewCheck.reason ?? 'Carimbo de revisão legado v1.' };
  }
  const reason = String(reviewCheck.reason ?? '');
  if (/defasado/iu.test(reason)) return { status: 'STALE', evidence: reason };
  if (!existsSync(reviewStampPath)) {
    return { status: 'UNVERIFIED', evidence: 'Revisão S4.1 ainda não registrada (contract-review.json ausente).' };
  }
  return { status: 'INVALID', evidence: reason || 'Carimbo contract-review.json inválido.' };
}

/** @returns {'normal' | 'high' | null} */
function normalizeRisk(value) {
  if (value === 'high') return 'high';
  return value === 'normal' ? 'normal' : null;
}

/** @returns {'normal' | 'high' | null} */
function resolveContractEffectiveRisk(stampCheck, riskEval) {
  if (stampCheck.ok && stampCheck.risk === 'high') return 'high';
  return normalizeRisk(riskEval.risk);
}

function safeArchitectureDigest(repositoryRoot) {
  try {
    return computeArchitectureDigest(repositoryRoot);
  } catch {
    return null;
  }
}

function inspectContractComponent(repositoryRoot, paths) {
  const contractRead = readSafeContractText(paths.contractMdPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return {
      present: false, unsafe: false, valid: false, sealed: false, risk: null, declaredRisk: null,
      riskSignals: [], authorizedPaths: [], semanticDigest: null, baseCommitSha: null,
      seal: { status: 'UNVERIFIED', evidence: 'Sem contract.md ativo.' },
      reviewS4_1: { status: 'UNVERIFIED', evidence: 'Sem contract.md ativo.' },
      firstError: null,
    };
  }
  if (contractRead.status !== 'OK' || !contractRead.text) {
    return {
      present: true, unsafe: true, valid: false, sealed: false, risk: null, declaredRisk: null,
      riskSignals: [], authorizedPaths: [], semanticDigest: null, baseCommitSha: null,
      seal: { status: 'INVALID', evidence: 'contract.md inválido, symlink ou fora do repositório.' },
      reviewS4_1: { status: 'INVALID', evidence: 'contract.md inválido, symlink ou fora do repositório.' },
      firstError: 'contract.md inválido, symlink ou fora do repositório.',
    };
  }

  const text = contractRead.text;
  const semanticDigest = computeContractSemanticDigest(text);
  const stampCheck = validateContractStamp({
    repositoryRoot,
    contractPath: paths.contractMdPath,
    stampPath: paths.contractVerifiedPath,
  });
  const reviewCheck = validateReviewStamp({
    repositoryRoot,
    contractPath: paths.contractMdPath,
    stampPath: paths.reviewStampPath,
  });
  const riskEval = evaluateEffectiveContractRisk({ markdown: text, repositoryRoot });
  const risk = resolveContractEffectiveRisk(stampCheck, riskEval);

  let valid = stampCheck.ok;
  let authorizedPaths = Array.isArray(stampCheck.stamp?.authorizedPaths) ? [...stampCheck.stamp.authorizedPaths] : [];
  let firstError = null;
  if (!stampCheck.ok) {
    const structural = verifyContractMarkdown({ repositoryRoot, contractPath: paths.contractMdPath, skipFileLineChecks: true });
    valid = structural.ok;
    authorizedPaths = structural.authorizedPaths;
    firstError = structural.errors[0] ?? null;
  }

  return {
    present: true,
    unsafe: false,
    valid,
    sealed: stampCheck.ok,
    risk,
    declaredRisk: riskEval.declaredRisk,
    riskSignals: riskEval.signals,
    authorizedPaths,
    semanticDigest,
    baseCommitSha: stampCheck.ok ? stampCheck.baseCommitSha : null,
    seal: classifySealStatus(stampCheck, paths.contractVerifiedPath),
    reviewS4_1: classifyReviewS41Status(reviewCheck, paths.reviewStampPath),
    firstError,
  };
}

function readRawCheckStamp(paths, repositoryRoot) {
  const res = readSafeJson(paths.lastCheckPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (res.status === 'MISSING') return { status: 'MISSING', value: null };
  if (res.status !== 'OK' || !res.value || typeof res.value !== 'object') return { status: 'INVALID', value: null };
  return { status: 'OK', value: res.value };
}

function hasValidV3StampFields(stamp) {
  return stamp.schema === CHECK_PASS_STAMP_SCHEMA
    && stamp.validatorVersion === CHECK_PASS_VALIDATOR_VERSION
    && typeof stamp.stateDigest === 'string' && stamp.stateDigest.length > 0
    && typeof stamp.treeSha === 'string' && GIT_TREE_SHA_PATTERN.test(stamp.treeSha);
}

function evaluateCheapCheckComponent({ rawStamp, repositoryRoot, paths, includeScenarioTrace }) {
  if (rawStamp.status === 'MISSING') {
    return { status: 'UNVERIFIED', treeSha: null, headTreeSha: null, treeMatchesHead: null, usedExpensiveTree: false, scenarioTrace: null, evidence: 'Sem carimbo last-check.json.' };
  }
  if (rawStamp.status !== 'OK' || !hasValidV3StampFields(rawStamp.value)) {
    return { status: 'INVALID', treeSha: null, headTreeSha: null, treeMatchesHead: null, usedExpensiveTree: false, scenarioTrace: null, evidence: 'Carimbo last-check.json malformado ou schema legado.' };
  }
  const stamp = rawStamp.value;
  const opts = {
    repositoryRoot,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  };
  const fresh = hasFreshCheckPassStamp(opts);
  const scenarioTrace = fresh && includeScenarioTrace ? readFreshScenarioTrace(opts) : null;
  const headTreeSha = fresh ? resolveHeadTreeSha(repositoryRoot) : null;
  const treeMatchesHead = fresh && typeof headTreeSha === 'string'
    ? stamp.treeSha === headTreeSha
    : null;
  let evidence = 'Carimbo last-check.json defasado frente ao working tree/HEAD atual.';
  if (fresh) {
    evidence = treeMatchesHead === true
      ? `treeSha ${stamp.treeSha.slice(0, 12)} idêntico à árvore de HEAD.`
      : `Check mecânico fresco (${stamp.schema}, tree ${stamp.treeSha.slice(0, 12)}).`;
  }
  return {
    status: fresh ? 'VERIFIED' : 'STALE',
    treeSha: stamp.treeSha,
    headTreeSha,
    treeMatchesHead,
    usedExpensiveTree: false,
    scenarioTrace,
    evidence,
  };
}

function stampMatchesReportContext(stamp, contract, archDigest) {
  const contractOk = !contract.present
    || !stamp.contractSemanticDigest
    || stamp.contractSemanticDigest === contract.semanticDigest;
  const archOk = !archDigest
    || !stamp.architectureDigest
    || stamp.architectureDigest === archDigest;
  return contractOk && archOk;
}

function makeReportCheckResult(overrides) {
  return {
    status: 'UNVERIFIED',
    treeSha: null,
    headTreeSha: null,
    treeMatchesHead: null,
    usedExpensiveTree: true,
    scenarioTrace: null,
    evidence: 'Sem carimbo last-check.json.',
    ...overrides,
  };
}

function extractValidStampTreeSha(stamp) {
  return typeof stamp.treeSha === 'string' && GIT_TREE_SHA_PATTERN.test(stamp.treeSha)
    ? stamp.treeSha
    : null;
}

function isValidReportRawStamp(rawStamp) {
  return rawStamp.status === 'OK'
    && typeof rawStamp.value?.stateDigest === 'string'
    && rawStamp.value.stateDigest.trim().length > 0;
}

function evaluateReportPreCommitFallback({ repositoryRoot, paths, treeSha, headTreeSha, treeMatchesHead, trace }) {
  const fresh = hasFreshCheckPassStamp({
    repositoryRoot,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    stampPath: paths.lastCheckPath,
  });
  const shortTree = treeSha ? treeSha.slice(0, 12) : 'legado';
  return makeReportCheckResult({
    status: fresh ? 'VERIFIED' : 'STALE',
    treeSha,
    headTreeSha,
    treeMatchesHead,
    scenarioTrace: fresh ? trace : null,
    evidence: fresh
      ? `Check mecânico fresco pré-commit (tree ${shortTree}).`
      : 'Último check não corresponde à árvore de HEAD nem ao working tree atual.',
  });
}

function isReportWorktreeClean(repositoryRoot) {
  const statusRes = runSafeGitCommand(
    ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'],
    { repositoryRoot },
  );
  if (!statusRes.ok) return false;
  return parseGitPorcelainZ(statusRes.output).entries.every(({ path }) => isHarnessRuntimePath(path));
}

function evaluateReportCheckComponent({ rawStamp, repositoryRoot, paths, contract, archDigest }) {
  const headTreeSha = resolveHeadTreeSha(repositoryRoot);
  if (rawStamp.status === 'MISSING') return makeReportCheckResult({ headTreeSha });
  if (!isValidReportRawStamp(rawStamp)) {
    return makeReportCheckResult({ status: 'INVALID', headTreeSha, evidence: 'Carimbo last-check.json inválido.' });
  }
  const stamp = rawStamp.value;
  const treeSha = extractValidStampTreeSha(stamp);
  const treeMatchesHead = treeSha && typeof headTreeSha === 'string' ? treeSha === headTreeSha : null;
  const trace = Array.isArray(stamp.scenarioTrace) ? stamp.scenarioTrace : null;
  if (treeMatchesHead === true && stampMatchesReportContext(stamp, contract, archDigest) && isReportWorktreeClean(repositoryRoot)) {
    return makeReportCheckResult({
      status: 'VERIFIED',
      treeSha,
      headTreeSha,
      treeMatchesHead: true,
      scenarioTrace: trace,
      evidence: `treeSha ${treeSha.slice(0, 12)} idêntico à árvore de HEAD.`,
    });
  }
  return evaluateReportPreCommitFallback({ repositoryRoot, paths, treeSha, headTreeSha, treeMatchesHead, trace });
}

function evaluateCheckComponent({ mode, repositoryRoot, paths, contract, archDigest }) {
  const rawStamp = readRawCheckStamp(paths, repositoryRoot);
  if (mode === 'report') return evaluateReportCheckComponent({ rawStamp, repositoryRoot, paths, contract, archDigest });
  return evaluateCheapCheckComponent({ rawStamp, repositoryRoot, paths, includeScenarioTrace: mode !== 'guard' });
}

function resolveAllowedWrites({ repositoryRoot, contract, allowPaths }) {
  const writes = new Set(['.harness/runtime/contract.md']);
  const runtimePaths = resolveRuntimePaths(repositoryRoot);
  if (existsSync(runtimePaths.contractJsonPath)) writes.add('.harness/runtime/contract.json');
  if (existsSync(resolve(runtimePaths.runtimeDir, 'decision.json'))) writes.add('.harness/runtime/decision.json');
  if (Array.isArray(allowPaths) && allowPaths.length > 0) {
    try {
      const roots = resolveSourceRoots(repositoryRoot);
      const { protectedPaths } = loadProjectConfig(repositoryRoot);
      for (const raw of allowPaths) {
        const norm = normalizeRepoRelativePath(repositoryRoot, raw);
        if (norm && isEditableProductPath(norm, roots, protectedPaths) && !roots.includes(norm)) {
          writes.add(norm);
        }
      }
    } catch {
      // Fail-closed: mantém apenas contract.md se config estiver inválida
    }
  } else if (contract.sealed) {
    for (const p of contract.authorizedPaths) writes.add(p);
  }
  return [...writes].sort(compareCodeUnits);
}

function evaluateReviewS42Component({ repositoryRoot, paths, contract, checkComp }) {
  if (!contract.present) {
    return { status: 'UNVERIFIED', required: false, evidence: 'Sem contract.md ativo.' };
  }
  const expectedTreeSha = checkComp.status === 'VERIFIED' ? checkComp.treeSha : null;
  const res = validateDiffReviewStamp({
    repositoryRoot,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    lastCheckPath: paths.lastCheckPath,
    stampPath: paths.diffReviewStampPath,
    expectedTreeSha,
    effectiveRisk: contract.risk,
  });
  if (res.status === 'NOT_REQUIRED') {
    return { status: 'NOT_REQUIRED', required: false, evidence: 'Revisão S4.2 do diff dispensada em risco normal.' };
  }
  if (res.status === 'ATTESTED' && res.stamp) {
    const by = res.stamp.reviewerId ? ` por ${res.stamp.reviewerId}` : '';
    return {
      status: 'ATTESTED',
      required: res.required,
      evidence: `Revisão S4.2 (${res.stamp.verdict}${by}) válida para tree ${res.stamp.treeSha.slice(0, 12)}.`,
    };
  }
  return {
    status: res.status,
    required: res.required,
    evidence: res.reason ?? 'Auditoria S4.2 do diff pendente.',
  };
}

function resolveLifecycleState({ hasBrief, contract, checkStatus, reviewS4_2 }) {
  if (!contract.present) return hasBrief ? 'BRIEF_READY' : 'IDLE';
  if (contract.unsafe || !contract.valid) return 'CONTRACT_DRAFT';
  if (!contract.sealed) {
    return isAttestationSatisfied(contract.reviewS4_1.status) ? 'SEAL_REQUIRED' : 'REVIEW_REQUIRED';
  }
  if (checkStatus !== 'VERIFIED') return 'IMPLEMENTING';
  return isAttestationSatisfied(reviewS4_2.status) ? 'READY_TO_COMMIT' : 'DIFF_REVIEW_REQUIRED';
}

function resolveReadyNextAction(checkComp) {
  if (checkComp.treeMatchesHead === true) {
    return { kind: 'complete', command: null, reason: 'Último check mecânico corresponde exatamente à árvore de HEAD.' };
  }
  return {
    kind: 'verify_staged',
    command: `git add -- <autorizados> && ${aegisCommand} verify-staged`,
    reason: 'Faça stage dos arquivos autorizados e valide com verify-staged antes de commitar.',
  };
}

function resolveNextAction({ state, contract, checkComp, reviewS4_2 }) {
  const staticActions = new Map([
    ['IDLE', { kind: 'generate_brief', command: `${aegisCommand} brief "<demanda>"`, reason: 'Gere o brief local antes de redigir o contrato.' }],
    ['BRIEF_READY', { kind: 'write_contract', command: `${aegisCommand} verify-contract --dry-run`, reason: 'Redija .harness/runtime/contract.md e valide o rascunho com --dry-run.' }],
    ['IMPLEMENTING', { kind: 'run_check', command: `${aegisCommand} check`, reason: 'Implemente os arquivos autorizados e rode o check mecânico completo.' }],
  ]);
  const preset = staticActions.get(state);
  if (preset) return preset;
  if (state === 'CONTRACT_DRAFT') {
    return { kind: 'fix_contract', command: `${aegisCommand} verify-contract --dry-run`, reason: contract.firstError ?? 'Corrija .harness/runtime/contract.md e revalide com --dry-run.' };
  }
  if (state === 'REVIEW_REQUIRED') {
    const cmd = contract.risk === 'high'
      ? `${aegisCommand} record-review PASS --reviewer <id> --review-digest <sha256>`
      : `${aegisCommand} record-review PASS`;
    return { kind: 'record_review', command: cmd, reason: contract.reviewS4_1.evidence };
  }
  if (state === 'SEAL_REQUIRED') {
    return { kind: 'human_seal', command: `${aegisCommand} verify-contract`, reason: contract.seal.evidence };
  }
  if (state === 'DIFF_REVIEW_REQUIRED') {
    const cmd = contract.risk === 'high'
      ? `${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>`
      : `${aegisCommand} record-review --stage S4.2 PASS`;
    return {
      kind: 'record_diff_review',
      command: cmd,
      reason: reviewS4_2.evidence,
    };
  }
  return resolveReadyNextAction(checkComp);
}

function resolveLegacyStatus(contract, hasBrief) {
  if (contract.present) return contract.sealed ? 'CONTRACT_VERIFIED' : 'CONTRACT_PRESENT';
  return hasBrief ? 'BRIEF_READY' : 'IDLE';
}

/**
 * Deriva o snapshot unificado de estado e confiança do Aegis (função única projetada em
 * `status`, `report`, `guard-path` e `verify-contract`).
 * - `mode: 'guard'` e `mode: 'status'` nunca executam `git add -A` nem `git write-tree`.
 * - `mode: 'report'` compara `last-check.treeSha` com `HEAD^{tree}`.
 * @param {{
 *   repositoryRoot: string,
 *   paths?: ReturnType<typeof resolveRuntimePaths> | null,
 *   mode?: 'guard' | 'status' | 'report',
 *   allowPaths?: string[],
 * }} options
 */
export function deriveTrustState({
  repositoryRoot,
  paths = null,
  mode = 'status',
  allowPaths = [],
}) {
  const effectivePaths = paths ?? resolveRuntimePaths(repositoryRoot);
  const hasBrief = existsSync(effectivePaths.briefMdPath);
  const archDigest = safeArchitectureDigest(repositoryRoot);
  const contract = inspectContractComponent(repositoryRoot, effectivePaths);
  const checkComp = evaluateCheckComponent({
    mode,
    repositoryRoot,
    paths: effectivePaths,
    contract,
    archDigest,
  });

  const reviewS4_2 = evaluateReviewS42Component({
    repositoryRoot,
    paths: effectivePaths,
    contract,
    checkComp,
  });

  const derived = deriveOverallTrust({
    mechanical: { check: checkComp.status },
    attestations: {
      contractSeal: contract.seal.status,
      reviewS4_1: contract.reviewS4_1.status,
      reviewS4_2: reviewS4_2.status,
    },
    risk: contract.risk,
  });

  const state = resolveLifecycleState({ hasBrief, contract, checkStatus: checkComp.status, reviewS4_2 });
  const allowedWrites = resolveAllowedWrites({ repositoryRoot, contract, allowPaths });
  const nextAction = resolveNextAction({ state, contract, checkComp, reviewS4_2 });
  const derivation = [
    { component: 'check', category: 'MECHANICAL', status: derived.mechanical.check, required: true, evidence: checkComp.evidence },
    { component: 'contractSeal', category: 'ATTESTATION', status: derived.attestations.contractSeal, required: true, evidence: contract.seal.evidence },
    { component: 'reviewS4_1', category: 'ATTESTATION', status: derived.attestations.reviewS4_1, required: contract.risk === 'high', evidence: contract.reviewS4_1.evidence },
    { component: 'reviewS4_2', category: 'ATTESTATION', status: derived.attestations.reviewS4_2, required: reviewS4_2.required, evidence: reviewS4_2.evidence },
  ];

  return {
    schema: TRUST_STATE_SCHEMA,
    mode,
    state,
    legacyStatus: resolveLegacyStatus(contract, hasBrief),
    hasBrief,
    allowedWrites,
    nextAction,
    architectureDigest: archDigest,
    trust: {
      overall: derived.overall,
      authorityScope: derived.authorityScope,
      mechanical: {
        check: derived.mechanical.check,
        treeSha: checkComp.treeSha,
        headTreeSha: checkComp.headTreeSha,
        treeMatchesHead: checkComp.treeMatchesHead,
        usedExpensiveTree: checkComp.usedExpensiveTree,
      },
      attestations: derived.attestations,
      derivation,
    },
    contract: {
      present: contract.present,
      sealed: contract.sealed,
      valid: contract.valid,
      risk: contract.risk,
      declaredRisk: contract.declaredRisk,
      riskSignals: contract.riskSignals,
      authorizedPaths: contract.authorizedPaths,
      semanticDigest: contract.semanticDigest,
      baseCommitSha: contract.baseCommitSha,
      scenarioTrace: checkComp.scenarioTrace,
    },
  };
}

/**
 * Extrai o envelope HATEOAS compacto `{ state, allowedWrites, nextAction }` de um snapshot derivado.
 * @param {ReturnType<typeof deriveTrustState>} snapshot
 */
export function buildActionEnvelope(snapshot) {
  return {
    state: snapshot.state,
    allowedWrites: [...snapshot.allowedWrites],
    nextAction: snapshot.nextAction ? { ...snapshot.nextAction } : null,
  };
}

/**
 * Renderiza a árvore determinística de derivação para `--explain`.
 * @param {ReturnType<typeof deriveTrustState>} snapshot
 * @returns {string}
 */
export function formatTrustExplanation(snapshot) {
  const lines = [
    `[AEGIS][EXPLAIN] overall=${snapshot.trust.overall} · state=${snapshot.state} · authority=${snapshot.trust.authorityScope}`,
  ];
  const entries = snapshot.trust.derivation;
  entries.forEach((entry, idx) => {
    const branch = idx === entries.length - 1 ? '└─' : '├─';
    lines.push(`${branch} [${entry.category}] ${entry.component}: ${entry.status} — ${entry.evidence}`);
  });
  if (snapshot.nextAction) {
    const cmdPart = snapshot.nextAction.command ? ` (${snapshot.nextAction.command})` : '';
    lines.push(`Próxima ação [${snapshot.nextAction.kind}]: ${snapshot.nextAction.reason}${cmdPart}`);
  }
  return `${lines.join('\n')}\n`;
}
