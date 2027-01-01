import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { hasFreshCheckPassStamp } from './check_stamp.mjs';
import { aegisCommand } from './command_name.mjs';
import { computeContractSemanticDigest } from './contract_json.mjs';
import {
  evaluateEffectiveContractRisk,
  independentReviewError,
  readSafeContract,
  validateContractStamp,
} from './contract_verifier.mjs';
import {
  CHECK_PASS_STAMP_SCHEMA,
  CHECK_PASS_VALIDATOR_VERSION,
  DIFF_REVIEW_STAMP_SCHEMA,
  resolveContractFixHint,
} from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeJson, writeFileAtomicSafe } from './safe_fs.mjs';
import { codingAgentEnvVars } from './subprocess_env.mjs';

const reviewStampVerdicts = new Set(['PASS', 'SKIP', 'FAIL']);
const sha256Pattern = /^[0-9a-f]{64}$/iu;
const gitTreeShaPattern = /^[0-9a-f]{40,64}$/u;

function detectAgentEnvName(env) {
  return codingAgentEnvVars.find((key) => {
    const val = env?.[key];
    return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
  }) ?? null;
}

// Entrada CLI: null = ausente. Carimbo gravado: null presente é malformado
// (allowNull false), só undefined = campo ausente.
function validateOptionalReviewerInputs(reviewerId, reviewDigest, { allowNull = true } = {}) {
  const absent = (value) => value === undefined || (allowNull && value === null);
  if (!absent(reviewerId) && (typeof reviewerId !== 'string' || reviewerId.trim().length === 0)) {
    return 'reviewerId inválido: forneça um identificador não vazio.';
  }
  if (!absent(reviewDigest) && (typeof reviewDigest !== 'string' || !sha256Pattern.test(reviewDigest))) {
    return 'reviewDigest inválido: forneça um hash SHA-256 de 64 dígitos hexadecimais.';
  }
  return null;
}

function isValidOptionalReviewerFields(parsed) {
  return validateOptionalReviewerInputs(parsed.reviewerId, parsed.reviewDigest, { allowNull: false }) === null;
}

function isValidDiffReviewStampShape(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (parsed.schema !== DIFF_REVIEW_STAMP_SCHEMA || parsed.stage !== 'S4.2') return false;
  if (!reviewStampVerdicts.has(parsed.verdict)) return false;
  if (typeof parsed.contractSemanticDigest !== 'string' || !sha256Pattern.test(parsed.contractSemanticDigest)) return false;
  if (typeof parsed.treeSha !== 'string' || !gitTreeShaPattern.test(parsed.treeSha)) return false;
  return isValidOptionalReviewerFields(parsed);
}

/**
 * Grava `.harness/runtime/diff-review.json` vinculado ao `treeSha` verificado e ao digest semântico do contrato.
 * @param {{
 *   stampPath: string,
 *   contractData: any,
 *   treeSha: string,
 *   verdict: 'PASS' | 'SKIP' | 'FAIL',
 *   reviewerId?: string | null,
 *   reviewDigest?: string | null,
 *   repositoryRoot?: string | null | undefined,
 * }} options
 */
async function writeDiffReviewStamp({
  stampPath,
  contractData,
  treeSha,
  verdict,
  reviewerId = null,
  reviewDigest = null,
  repositoryRoot = undefined,
}) {
  if (!reviewStampVerdicts.has(verdict)) throw new Error(`invalid_review_verdict:${verdict}`);
  if (typeof treeSha !== 'string' || !gitTreeShaPattern.test(treeSha)) throw new Error('invalid_diff_review_tree_sha');
  const reviewerInputErr = validateOptionalReviewerInputs(reviewerId, reviewDigest);
  if (reviewerInputErr) throw new Error(`invalid_diff_review_input:${reviewerInputErr}`);
  const semanticDigest = computeContractSemanticDigest(contractData);
  const stamp = {
    schema: DIFF_REVIEW_STAMP_SCHEMA,
    stage: 'S4.2',
    verdict,
    contractSemanticDigest: semanticDigest,
    treeSha,
    ...(reviewerId ? { reviewerId } : {}),
    ...(reviewDigest ? { reviewDigest: reviewDigest.toLowerCase() } : {}),
  };
  await writeFileAtomicSafe(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, {
    repositoryRoot,
    unsafeError: 'unsafe_diff_review_stamp_symlink',
  });
  return stamp;
}

function hasValidV3CheckTreeStamp(stamp) {
  return stamp.schema === CHECK_PASS_STAMP_SCHEMA
    && stamp.validatorVersion === CHECK_PASS_VALIDATOR_VERSION
    && typeof stamp.treeSha === 'string'
    && gitTreeShaPattern.test(stamp.treeSha);
}

/**
 * Lê o `treeSha` oficial do `last-check.json` somente se o carimbo v3 estiver fresco no working tree atual.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath?: string | null,
 *   lastCheckPath?: string | null,
 * }} options
 */
function readFreshCheckTreeSha({
  repositoryRoot,
  contractPath,
  contractVerifiedPath = null,
  lastCheckPath = null,
}) {
  const runtimeDir = dirname(contractPath);
  const resolvedCheckPath = lastCheckPath ?? resolve(runtimeDir, 'last-check.json');
  const resolvedVerifiedPath = contractVerifiedPath ?? resolve(runtimeDir, 'contract-verified.json');
  const raw = readSafeJson(resolvedCheckPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (raw.status === 'MISSING') {
    return { ok: false, treeSha: null, reason: `Carimbo last-check.json ausente; rode ${aegisCommand} check antes de registrar a revisão S4.2.` };
  }
  if (raw.status !== 'OK' || !raw.value || typeof raw.value !== 'object') {
    return { ok: false, treeSha: null, reason: `Carimbo last-check.json inválido; rode ${aegisCommand} check novamente.` };
  }
  if (!hasValidV3CheckTreeStamp(raw.value)) {
    return { ok: false, treeSha: null, reason: `Carimbo last-check.json sem treeSha v3 válido; rode ${aegisCommand} check novamente.` };
  }
  const fresh = hasFreshCheckPassStamp({
    repositoryRoot,
    contractPath,
    contractVerifiedPath: resolvedVerifiedPath,
    stampPath: resolvedCheckPath,
  });
  if (!fresh) {
    return { ok: false, treeSha: null, reason: `Carimbo last-check.json defasado frente ao working tree atual; rode ${aegisCommand} check antes de registrar a revisão S4.2.` };
  }
  return { ok: true, treeSha: raw.value.treeSha, reason: null };
}

function resolveEffectiveRiskForDiffReview({ repositoryRoot, contractPath, contractVerifiedPath, contractData }) {
  const stampCheck = validateContractStamp({
    repositoryRoot,
    contractPath,
    stampPath: contractVerifiedPath,
  });
  if (stampCheck.ok && stampCheck.risk === 'high') return 'high';
  const riskEval = evaluateEffectiveContractRisk({ data: contractData, repositoryRoot });
  if (riskEval.error || riskEval.risk === 'high') return 'high';
  return riskEval.risk === 'normal' ? 'normal' : 'high';
}

/**
 * @typedef {{
 *   schema: string,
 *   stage: 'S4.2',
 *   verdict: 'PASS' | 'SKIP',
 *   contractSemanticDigest: string,
 *   treeSha: string,
 *   reviewerId?: string,
 *   reviewDigest?: string,
 * }} DiffReviewStamp
 */

function resolveDiffReviewFixHint(code, required) {
  if (!code) return null;
  if (!required && code === 'DIFF_REVIEW_STALE') {
    return `Rode ${aegisCommand} check e re-registre com ${aegisCommand} record-review --stage S4.2 PASS (ou remova .harness/runtime/diff-review.json residual em risco normal).`;
  }
  if (!required && code === 'DIFF_REVIEW_INVALID') {
    return `Substitua .harness/runtime/diff-review.json com ${aegisCommand} record-review --stage S4.2 PASS (ou remova o carimbo residual em risco normal).`;
  }
  // Catálogo é caixa-preta (ação projetada); o gate CLI/pre-commit/doctor também
  // nomeia o comando explícito com reviewer/digest exigidos em risco alto.
  const hint = resolveContractFixHint(code);
  return required && hint
    ? `${hint} Alternativa CLI: ${aegisCommand} record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>.`
    : hint;
}

/**
 * @param {{
 *   ok: boolean,
 *   required: boolean,
 *   status: 'ATTESTED' | 'NOT_REQUIRED' | 'UNVERIFIED' | 'STALE' | 'INVALID',
 *   code?: string | null,
 *   reason?: string | null,
 *   stamp?: DiffReviewStamp | null,
 * }} options
 */
function buildDiffReviewResult({ ok, required, status, code = null, reason = null, stamp = null }) {
  return {
    ok,
    required,
    status,
    code,
    reason,
    fixHint: resolveDiffReviewFixHint(code, required),
    stamp,
  };
}

function validateDiffReviewTreeBinding({ stamp, risk, repositoryRoot, contractPath, contractVerifiedPath, lastCheckPath, expectedTreeSha }) {
  const required = risk === 'high';
  let targetTreeSha = expectedTreeSha;
  if (targetTreeSha === undefined) {
    const freshCheck = readFreshCheckTreeSha({ repositoryRoot, contractPath, contractVerifiedPath, lastCheckPath });
    targetTreeSha = freshCheck.ok ? freshCheck.treeSha : null;
  }
  if (!targetTreeSha || !gitTreeShaPattern.test(targetTreeSha)) {
    return buildDiffReviewResult({
      ok: false,
      required,
      status: 'STALE',
      code: 'DIFF_REVIEW_STALE',
      reason: 'Carimbo S4.2 sem check mecânico fresco correspondente ao working tree atual.',
    });
  }
  if (stamp.treeSha !== targetTreeSha) {
    return buildDiffReviewResult({
      ok: false,
      required,
      status: 'STALE',
      code: 'DIFF_REVIEW_STALE',
      reason: `Carimbo S4.2 defasado: treeSha revisado (${stamp.treeSha.slice(0, 12)}) difere da árvore atual (${targetTreeSha.slice(0, 12)}).`,
    });
  }
  return buildDiffReviewResult({ ok: true, required, status: 'ATTESTED', stamp });
}

function validateParsedDiffReviewStamp({
  stamp,
  risk,
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  lastCheckPath,
  contractData,
  expectedTreeSha,
}) {
  const required = risk === 'high';
  const reviewerErr = independentReviewError({
    repositoryRoot,
    risk,
    verdict: stamp.verdict,
    reviewerId: stamp.reviewerId ?? null,
    reviewDigest: stamp.reviewDigest ?? null,
  });
  if (reviewerErr) {
    return buildDiffReviewResult({ ok: false, required, status: 'INVALID', code: 'DIFF_REVIEW_INVALID', reason: reviewerErr });
  }
  if (stamp.verdict === 'FAIL') {
    return buildDiffReviewResult({ ok: false, required, status: 'INVALID', code: 'DIFF_REVIEW_FAILED', reason: 'Revisão S4.2 registrou FAIL: corrija o diff e reaudite; FAIL nunca atesta PASS.' });
  }
  if (stamp.contractSemanticDigest !== computeContractSemanticDigest(contractData)) {
    return buildDiffReviewResult({
      ok: false,
      required,
      status: 'STALE',
      code: 'DIFF_REVIEW_STALE',
      reason: 'Carimbo S4.2 defasado: contract.json mudou após a revisão do diff.',
    });
  }
  return validateDiffReviewTreeBinding({
    stamp,
    risk,
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    lastCheckPath,
    expectedTreeSha,
  });
}

function resolveMissingDiffReviewResult(required) {
  return required
    ? buildDiffReviewResult({
      ok: false,
      required: true,
      status: 'UNVERIFIED',
      code: 'DIFF_REVIEW_REQUIRED',
      reason: 'Auditoria S4.2 do diff ainda não registrada para contrato de risco alto (.harness/runtime/diff-review.json ausente).',
    })
    : buildDiffReviewResult({ ok: true, required: false, status: 'NOT_REQUIRED' });
}

function resolveDiffReviewRisk({ effectiveRisk, repositoryRoot, contractPath, contractVerifiedPath, contractData }) {
  if (effectiveRisk === 'normal' || effectiveRisk === 'high') return effectiveRisk;
  return resolveEffectiveRiskForDiffReview({ repositoryRoot, contractPath, contractVerifiedPath, contractData });
}

/**
 * Valida `.harness/runtime/diff-review.json` contra risco efetivo, `contractSemanticDigest` e `treeSha` atual.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath?: string | null,
 *   lastCheckPath?: string | null,
 *   stampPath?: string | null,
 *   expectedTreeSha?: string | null | undefined,
 *   effectiveRisk?: 'normal' | 'high' | null,
 * }} options
 */
export function validateDiffReviewStamp({
  repositoryRoot,
  contractPath,
  contractVerifiedPath = null,
  lastCheckPath = null,
  stampPath = null,
  expectedTreeSha,
  effectiveRisk,
}) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return buildDiffReviewResult({ ok: true, required: false, status: 'NOT_REQUIRED' });
  }
  if (contractRead.status !== 'OK' || !contractRead.data) {
    return buildDiffReviewResult({
      ok: false,
      required: true,
      status: 'INVALID',
      code: 'DIFF_REVIEW_INVALID',
      reason: contractRead.status === 'MD_ONLY'
        ? 'contract.md sem contract.json não é contrato (render somente leitura); submeta um decision.json via observe/act.'
        : 'contract.json inválido, symlink ou fora do repositório.',
    });
  }
  const resolvedStampPath = stampPath ?? resolve(dirname(contractPath), 'diff-review.json');
  const risk = resolveDiffReviewRisk({
    effectiveRisk,
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    contractData: contractRead.data,
  });
  const required = risk === 'high';
  const raw = readSafeJson(resolvedStampPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (raw.status === 'MISSING') return resolveMissingDiffReviewResult(required);
  if (raw.status !== 'OK' || !isValidDiffReviewStampShape(raw.value)) {
    return buildDiffReviewResult({
      ok: false,
      required,
      status: 'INVALID',
      code: 'DIFF_REVIEW_INVALID',
      reason: 'Carimbo .harness/runtime/diff-review.json inválido, malformado ou inseguro.',
    });
  }
  return validateParsedDiffReviewStamp({
    stamp: raw.value,
    risk,
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    lastCheckPath,
    contractData: contractRead.data,
    expectedTreeSha,
  });
}

function failCliDiffReview(code, message) {
  return {
    ok: false,
    stage: 'S4.2',
    code,
    errors: [message],
    fixHint: resolveContractFixHint(code),
  };
}

function checkSkipAgentPolicy(verdict, env) {
  if (verdict !== 'SKIP') return null;
  const agentEnv = detectAgentEnvName(env);
  if (!agentEnv) return null;
  return failCliDiffReview(
    'DIFF_REVIEW_INVALID',
    `Registro SKIP S4.2 exclusivo do humano no terminal: sessão de agente detectada (${agentEnv}); peça ao humano ou registre PASS da revisão independente S4.2.`,
  );
}

/**
 * Orquestração de `record-review --stage S4.2` usada pela casca fina `lib/aegis_cli.mjs`.
 * @param {{
 *   paths: { root: string, contractMdPath: string, contractVerifiedPath: string, lastCheckPath: string, diffReviewStampPath: string },
 *   verdict: 'PASS' | 'SKIP' | 'FAIL',
 *   reviewerId: string | null,
 *   reviewDigest: string | null,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export async function recordDiffReviewForCli({ paths, verdict, reviewerId, reviewDigest, env = process.env }) {
  const skipFailure = checkSkipAgentPolicy(verdict, env);
  if (skipFailure) return skipFailure;
  const stampCheck = validateContractStamp({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    stampPath: paths.contractVerifiedPath,
  });
  if (!stampCheck.ok || !stampCheck.contractData) {
    return failCliDiffReview(
      stampCheck.code ?? 'DIFF_REVIEW_INVALID',
      stampCheck.reason ?? 'Contrato selado obrigatório antes de registrar a revisão S4.2 do diff.',
    );
  }
  const freshCheck = readFreshCheckTreeSha({
    repositoryRoot: paths.root,
    contractPath: paths.contractMdPath,
    contractVerifiedPath: paths.contractVerifiedPath,
    lastCheckPath: paths.lastCheckPath,
  });
  if (!freshCheck.ok || !freshCheck.treeSha) {
    return failCliDiffReview('DIFF_REVIEW_STALE', freshCheck.reason ?? `Rode ${aegisCommand} check antes de registrar a revisão S4.2.`);
  }
  const reviewerInputErr = validateOptionalReviewerInputs(reviewerId, reviewDigest);
  if (reviewerInputErr) return failCliDiffReview('DIFF_REVIEW_INVALID', reviewerInputErr);
  const gateError = independentReviewError({
    repositoryRoot: paths.root,
    risk: stampCheck.risk,
    verdict,
    reviewerId: /** @type {any} */ (reviewerId),
    reviewDigest: /** @type {any} */ (reviewDigest),
  });
  if (gateError) return failCliDiffReview('DIFF_REVIEW_INVALID', gateError);
  const written = await writeDiffReviewStamp({
    stampPath: paths.diffReviewStampPath,
    contractData: stampCheck.contractData,
    treeSha: freshCheck.treeSha,
    verdict,
    reviewerId,
    reviewDigest,
    repositoryRoot: paths.root,
  });
  return {
    ok: true,
    stage: 'S4.2',
    verdict: written.verdict,
    stampPath: '.harness/runtime/diff-review.json',
    treeSha: written.treeSha,
    contractSemanticDigest: written.contractSemanticDigest,
  };
}
