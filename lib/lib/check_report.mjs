import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { evaluateApiSurfaceDiff, extractAcknowledgedApiBreaks } from './api_surface.mjs';
import { computeArchitectureDigest } from './architecture_rules.mjs';
import { canonicalDigest, isPlainObject } from './canonical_json.mjs';
import { computeContractSemanticDigest } from './contract_json.mjs';
import {
  evaluateEffectiveContractRisk,
  readSafeContract,
  resolveGitHeadSha,
  validateContractStamp,
} from './contract_verifier.mjs';
import { resolveHeadTreeSha } from './git_tree.mjs';
import { CHECK_PASS_STAMP_SCHEMA } from './protocol_manifest.mjs';
import { parseGitNameStatusZ, runGitCommand } from './review_delta.mjs';
import { readSafeJson } from './safe_fs.mjs';
import { deriveTrustState } from './trust_state.mjs';
import { resolveRuntimePaths } from './workspace_observer.mjs';
import { aegisCommand } from './command_name.mjs';

function git(repositoryRoot, args) {
  const res = runGitCommand(args, repositoryRoot);
  return res.ok ? res.output.trim() : null;
}

// Nomes crus via -z: newline/aspas/unicode no nome não quebram nem são quotados.
function gitZFiles(repositoryRoot, args) {
  const res = runGitCommand(['-c', 'core.quotepath=false', ...args], repositoryRoot, { trimOutput: false });
  return res.ok ? res.output.split('\0').filter(Boolean) : null;
}

function readStamp(path, repositoryRoot) {
  const res = readSafeJson(path, { repositoryRoot });
  return res.status === 'OK' && res.value && typeof res.value === 'object' ? res.value : null;
}

function strOrNull(value) {
  return typeof value === 'string' ? value : null;
}

// Só entrada passed com id AC válido conta como mapeamento aprovado;
// failed/skipped/forjado continua visível no bruto, nunca como aprovado.
function passedTraceEntries(trace) {
  if (!Array.isArray(trace)) return [];
  return trace.filter((e) => e && typeof e === 'object' && e.status === 'passed'
    && typeof e.id === 'string' && /^AC-\d+(?:-\d+)?$/u.test(e.id));
}

function summarizeTrace(trace) {
  if (!Array.isArray(trace)) return [];
  return trace
    .filter((e) => e && typeof e.id === 'string' && typeof e.file === 'string')
    .map((e) => ({ id: e.id, status: e.status ?? null, file: e.file, title: strOrNull(e.title) }));
}

function summarizeHead(repositoryRoot) {
  const sha = git(repositoryRoot, ['rev-parse', 'HEAD']);
  if (!sha) return null;
  // --first-parent: merge lista o delta contra o 1º pai (diff-tree puro lista nada em merge).
  const files = gitZFiles(repositoryRoot, ['show', '--first-parent', '--format=', '--name-only', '-z', 'HEAD']);
  return {
    sha,
    treeSha: resolveHeadTreeSha(repositoryRoot),
    subject: git(repositoryRoot, ['log', '-1', '--format=%s']),
    files: files ?? [],
  };
}

function buildContractSummary({ repositoryRoot, contractPath, contractVerifiedPath }) {
  const contract = readSafeContract(contractPath, { repositoryRoot });
  if (contract.status === 'MISSING') {
    return { present: false, risk: null, digest: null, sealed: false, baseCommitSha: null };
  }
  if (contract.status !== 'OK' || !contract.data) {
    return { present: true, risk: null, digest: null, sealed: false, baseCommitSha: null };
  }
  const stamp = validateContractStamp({ repositoryRoot, contractPath, stampPath: contractVerifiedPath });
  const effectiveRisk = evaluateEffectiveContractRisk({
    data: contract.data,
    repositoryRoot,
  }).risk;
  return {
    present: true,
    risk: stamp.ok && stamp.risk === 'high' ? 'high' : effectiveRisk,
    digest: computeContractSemanticDigest(contract.data),
    sealed: stamp.ok,
    baseCommitSha: stamp.ok ? stamp.baseCommitSha : null,
  };
}

function buildTreeLimitLine(lastCheck, head) {
  if (!lastCheck?.treeSha || typeof head?.treeSha !== 'string') {
    return 'O carimbo de último check é pré-commit e não comprova correspondência criptográfica direta com o commit em HEAD.';
  }
  if (lastCheck.treeMatchesHead === true) {
    return 'O carimbo de último check registra treeSha idêntico à árvore do commit em HEAD; o conteúdo verificado corresponde ao commit.';
  }
  return 'O carimbo de último check registra treeSha diferente da árvore do commit em HEAD; não afirma correspondência com o HEAD.';
}

function buildReportLimits({ contractSummary, lastCheck, head }) {
  const limits = [
    buildTreeLimitLine(lastCheck, head),
    'Escopo de autoridade (Opção A / LOCAL_NON_DRIFT): este relatório comprova não-deriva local; o selo humano local atua como controle anti-atalho e a autoridade de merge depende de aegis check --ci --base <ref> + revisão humana no PR.',
  ];
  if (!contractSummary.sealed || !lastCheck) {
    limits.push('Sem contrato selado ou carimbo de último check: rastreabilidade AC -> teste não verificada.');
  }
  return limits;
}

function summarizeApiSurfaceForReport({ repositoryRoot, head, contractSummary, contractData }) {
  const empty = { baseRef: null, filesAnalyzed: 0, added: [], removed: [], kindChanged: [], signatureChanged: [], acknowledgedCount: 0, breakingCount: 0 };
  if (!head?.sha) return empty;
  const useContractBase = typeof contractSummary.baseCommitSha === 'string'
    && contractSummary.baseCommitSha.length > 0
    && contractSummary.baseCommitSha !== head.sha;
  const baseRef = useContractBase ? contractSummary.baseCommitSha : git(repositoryRoot, ['rev-parse', '--verify', 'HEAD~1']);
  if (!baseRef) return empty;

  const changedFiles = useContractBase
    ? (gitZFiles(repositoryRoot, ['diff', '--name-only', '-z', `${baseRef}..${head.sha}`]) ?? head.files)
    : head.files;
  const diff = evaluateApiSurfaceDiff({
    repositoryRoot,
    baseCommitSha: baseRef,
    headRef: head.sha,
    changedFiles,
    acknowledgedSymbols: extractAcknowledgedApiBreaks(contractData?.decisions),
  });
  return {
    baseRef,
    filesAnalyzed: diff.filesAnalyzed,
    added: diff.added.map((e) => ({ file: e.file, name: e.name, kind: e.kind })),
    removed: diff.removed.map((e) => ({ file: e.file, name: e.name, kind: e.kind })),
    kindChanged: diff.kindChanged.map((e) => ({ file: e.file, name: e.name, beforeKind: e.beforeKind, afterKind: e.afterKind })),
    signatureChanged: diff.signatureChanged.map((e) => ({ file: e.file, name: e.name, kind: e.kind, changes: e.changes })),
    acknowledgedCount: diff.acknowledged.length,
    breakingCount: diff.breaking.length,
  };
}

/**
 * Resumo auditável pós-commit: só fatos lidos de Git e dos carimbos locais.
 * Compara o treeSha registrado no último check com a árvore do HEAD quando
 * disponíveis, sem inferir autoridade além do que os digests provam.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   lastCheckPath: string,
 *   reviewStampPath: string,
 *   contractVerifiedPath?: string,
 * }} options
 */
export function buildCheckReport({
  repositoryRoot,
  contractPath,
  lastCheckPath,
  reviewStampPath,
  contractVerifiedPath = resolve(repositoryRoot, '.harness/runtime/contract-verified.json'),
}) {
  const checkStamp = readStamp(lastCheckPath, repositoryRoot);
  const reviewStamp = readStamp(reviewStampPath, repositoryRoot);
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  const contractSummary = buildContractSummary({ repositoryRoot, contractPath, contractVerifiedPath });
  const head = summarizeHead(repositoryRoot);
  const lastCheckTreeSha = checkStamp ? strOrNull(checkStamp.treeSha) : null;
  const lastCheck = checkStamp
    ? {
      schema: strOrNull(checkStamp.schema),
      stateDigest: strOrNull(checkStamp.stateDigest),
      treeSha: lastCheckTreeSha,
      treeMatchesHead: lastCheckTreeSha && typeof head?.treeSha === 'string' ? lastCheckTreeSha === head.treeSha : null,
      scenarioTrace: summarizeTrace(checkStamp.scenarioTrace),
    }
    : null;
  const basePaths = resolveRuntimePaths(repositoryRoot);
  const trustSnapshot = deriveTrustState({
    repositoryRoot,
    paths: {
      ...basePaths,
      contractMdPath: contractPath,
      lastCheckPath,
      reviewStampPath,
      contractVerifiedPath,
    },
    mode: 'report',
  });
  const payload = {
    schema: 'aegis.report.v1',
    head,
    workingTreeClean: git(repositoryRoot, ['status', '--porcelain']) === '',
    architectureDigest: computeArchitectureDigest(repositoryRoot),
    contract: contractSummary,
    lastCheck,
    review: reviewStamp
      ? { verdict: strOrNull(reviewStamp.verdict), reviewerId: strOrNull(reviewStamp.reviewerId), reviewDigest: strOrNull(reviewStamp.reviewDigest) }
      : null,
    trust: trustSnapshot.trust,
    apiSurface: summarizeApiSurfaceForReport({
      repositoryRoot,
      head,
      contractSummary,
      contractData: contractRead.status === 'OK' ? contractRead.data : null,
    }),
    limits: buildReportLimits({ contractSummary, lastCheck, head }),
  };
  return { ...payload, reportDigest: canonicalDigest(payload) };
}

function failReceipt(reason, details = [reason]) {
  return {
    ok: false,
    code: 'CI_RECEIPT_INVALID',
    reason,
    fixHint: `Gere um novo recibo com '${aegisCommand} report --json > receipt.json' no commit HEAD atual e reexecute --ci.`,
    details,
    summary: null,
    unverified: ['contract_seal', 'ac_test_mapping', 'review_s4_1', 'local_human_seal_authority'],
  };
}

const reportDigestPattern = /^[0-9a-f]{64}$/u;

function verifyReceiptDigestIntegrity(receipt) {
  // A2: reportDigest é obrigatório e deve ser sha256 hex de 64 chars;
  // ausente/malformado nunca é tratado como íntegro.
  if (typeof receipt['reportDigest'] !== 'string' || !reportDigestPattern.test(receipt['reportDigest'])) return false;
  const payload = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== 'reportDigest'));
  return canonicalDigest(payload) === receipt['reportDigest'];
}

function checkReceiptArchitectureMatch(receiptArch, currentArch) {
  if (currentArch !== null && receiptArch !== currentArch) {
    return 'Recibo divergente de ARCHITECTURE.md atual (architectureDigest incompatível).';
  }
  if (currentArch === null && typeof receiptArch === 'string') {
    return 'Recibo declara architectureDigest, mas ARCHITECTURE.md está ausente no repositório.';
  }
  return null;
}

function objOrNull(value) {
  return isPlainObject(value) ? value : null;
}

function computeReceiptUnverified(contract, lastCheck, review) {
  const unverified = [];
  if (!contract?.['sealed']) unverified.push('contract_seal');
  if (passedTraceEntries(lastCheck?.['scenarioTrace']).length === 0) unverified.push('ac_test_mapping');
  const verdict = review?.['verdict'];
  if (verdict !== 'PASS' && verdict !== 'SKIP') unverified.push('review_s4_1');
  unverified.push('local_human_seal_authority');
  return unverified;
}

function validateReceiptV3Tree(lastCheckSchema, receiptHeadTree, receiptLastTree) {
  if (lastCheckSchema !== CHECK_PASS_STAMP_SCHEMA) return null;
  return receiptHeadTree && receiptLastTree
    ? null
    : 'Recibo v3 sem treeSha completo (head.treeSha/lastCheck.treeSha ausente).';
}

function receiptTreeFields(receipt) {
  const head = objOrNull(receipt['head']);
  const lastCheck = objOrNull(receipt['lastCheck']);
  return {
    headTree: head ? strOrNull(head['treeSha']) : null,
    lastTree: lastCheck ? strOrNull(lastCheck['treeSha']) : null,
    schema: lastCheck ? strOrNull(lastCheck['schema']) : null,
  };
}

function receiptTreeMismatch({ headTreeSha, receiptHeadTree, receiptLastTree }) {
  if (headTreeSha && receiptHeadTree && receiptHeadTree !== headTreeSha) {
    return `Recibo divergente da árvore do HEAD atual (${receiptHeadTree.slice(0, 12)} !== ${headTreeSha.slice(0, 12)}).`;
  }
  if (receiptHeadTree && receiptLastTree && receiptHeadTree !== receiptLastTree) {
    return 'Recibo divergente: lastCheck.treeSha não corresponde a head.treeSha.';
  }
  if (headTreeSha && receiptLastTree && receiptLastTree !== headTreeSha) {
    return 'Recibo divergente: lastCheck.treeSha não corresponde à árvore do HEAD atual.';
  }
  return null;
}

function validateReceiptTreeCorrespondence(receipt, headTreeSha) {
  const { headTree: receiptHeadTree, lastTree: receiptLastTree, schema: lastCheckSchema } = receiptTreeFields(receipt);
  const schemaErr = validateReceiptV3Tree(lastCheckSchema, receiptHeadTree, receiptLastTree);
  if (schemaErr) return schemaErr;
  return receiptTreeMismatch({ headTreeSha, receiptHeadTree, receiptLastTree });
}

function receiptDigestError(receipt) {
  if (verifyReceiptDigestIntegrity(receipt)) return null;
  return typeof receipt['reportDigest'] === 'string' && reportDigestPattern.test(receipt['reportDigest'])
    ? 'Recibo adulterado: reportDigest não corresponde ao conteúdo.'
    : 'Recibo inválido: reportDigest ausente ou malformado (esperado sha256 hex de 64 chars).';
}

/**
 * @param {any} receipt
 * @param {string} headSha
 * @param {string | null} architectureDigest
 * @param {string | null} [headTreeSha]
 */
function findReceiptValidationError(receipt, headSha, architectureDigest, headTreeSha = null) {
  const digestErr = receiptDigestError(receipt);
  if (digestErr) return digestErr;
  const head = objOrNull(receipt['head']);
  const receiptHead = head ? strOrNull(head['sha']) : null;
  if (!receiptHead || receiptHead !== headSha) {
    return `Recibo divergente do HEAD atual (${receiptHead ? receiptHead.slice(0, 12) : 'ausente'} !== ${headSha.slice(0, 12)}).`;
  }
  const archErr = checkReceiptArchitectureMatch(strOrNull(receipt['architectureDigest']), architectureDigest);
  if (archErr) return archErr;
  const treeErr = validateReceiptTreeCorrespondence(receipt, headTreeSha);
  if (treeErr) return treeErr;
  const lastCheck = objOrNull(receipt['lastCheck']);
  const stateDigest = lastCheck ? strOrNull(lastCheck['stateDigest']) : null;
  if (!stateDigest || !stateDigest.trim()) {
    return 'Recibo sem carimbo válido de último check (lastCheck.stateDigest ausente).';
  }
  return null;
}

/**
 * Fonte única de validação de recibos `aegis.report.v1` em modo CI stateless.
 * @param {{ receipt: unknown, headSha: string, architectureDigest: string | null, headTreeSha?: string | null }} options
 */
export function validateCheckReceipt({ receipt, headSha, architectureDigest, headTreeSha = null }) {
  if (!isPlainObject(receipt) || receipt['schema'] !== 'aegis.report.v1') {
    return failReceipt('Recibo inválido: schema esperado aegis.report.v1.');
  }
  const error = findReceiptValidationError(receipt, headSha, architectureDigest, headTreeSha);
  if (error) return failReceipt(error);
  const lastCheck = objOrNull(receipt['lastCheck']);
  const contract = objOrNull(receipt['contract']);
  const review = objOrNull(receipt['review']);
  const trace = lastCheck?.['scenarioTrace'];
  return {
    ok: true,
    code: 'PASS',
    reason: 'Recibo compatível com HEAD e ARCHITECTURE.md.',
    fixHint: null,
    details: [],
    summary: {
      verified: true,
      reportDigest: strOrNull(receipt['reportDigest']),
      contractSealed: Boolean(contract?.['sealed']),
      contractDigest: contract ? strOrNull(contract['digest']) : null,
      reviewVerdict: review ? strOrNull(review['verdict']) : null,
      scenarioCount: passedTraceEntries(trace).length,
      treeSha: lastCheck ? strOrNull(lastCheck['treeSha']) : null,
    },
    unverified: computeReceiptUnverified(contract, lastCheck, review),
  };
}

function lastCheckLines(lastCheck) {
  if (!lastCheck) return [`- último check: sem carimbo (rode ${aegisCommand} check antes de commitar)`];
  const trace = Array.isArray(lastCheck.scenarioTrace) ? lastCheck.scenarioTrace : [];
  const acs = passedTraceEntries(trace).map((e) => e.id).join(', ') || 'nenhum';
  const notApproved = trace.filter((e) => e && typeof e.id === 'string' && e.status !== 'passed')
    .slice(0, 10).map((e) => `${e.id.replace(/\s+/gu, ' ').slice(0, 32)}(${typeof e.status === 'string' ? e.status.replace(/\s+/gu, ' ').slice(0, 16) : '?'})`)
    .join(', ');
  const tree = lastCheck.treeSha ? ` · tree ${lastCheck.treeSha.slice(0, 12)}` : '';
  const note = lastCheck.treeMatchesHead === true
    ? '- nota: treeSha do último check corresponde à árvore do HEAD atual.'
    : '- nota: o carimbo é pré-commit; este relatório não afirma correspondência com o HEAD.';
  return [
    `- último check: carimbo ${lastCheck.schema ?? '?'} digest ${lastCheck.stateDigest?.slice(0, 12) ?? '?'}${tree} · AC aprovados: ${acs}${notApproved ? ` · AC não aprovados no carimbo: ${notApproved}` : ''}`,
    note,
  ];
}

function reviewLine(review) {
  if (!review) return '- revisão S4.1: sem carimbo';
  const by = review.reviewerId ? ` por ${review.reviewerId}` : '';
  const digest = review.reviewDigest ? ` digest ${review.reviewDigest.slice(0, 12)}` : '';
  return `- revisão S4.1: ${review.verdict ?? '?'}${by}${digest}`;
}

const ciUnverifiedBase = ['contract_seal', 'ac_test_mapping', 'review_s4_1', 'local_human_seal_authority'];

function resolveCiBaseAndHead(repositoryRoot, baseRef) {
  if (typeof baseRef !== 'string' || baseRef.trim().length === 0 || baseRef.startsWith('-')) {
    return { ok: false, baseSha: null, mergeBaseSha: null, headSha: null, error: `Referência --base inválida: ${String(baseRef ?? '')}` };
  }
  if (!runGitCommand(['rev-parse', '--is-inside-work-tree'], repositoryRoot).ok) {
    return { ok: false, baseSha: null, mergeBaseSha: null, headSha: null, error: 'Repositório git ausente ou inacessível para modo --ci.' };
  }
  const headSha = resolveGitHeadSha(repositoryRoot);
  if (!headSha) {
    return { ok: false, baseSha: null, mergeBaseSha: null, headSha: null, error: 'HEAD ausente no repositório git.' };
  }
  const baseRes = runGitCommand(['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], repositoryRoot);
  if (!baseRes.ok || !baseRes.output.trim()) {
    return { ok: false, baseSha: null, mergeBaseSha: null, headSha, error: `Referência --base inexistente ou inválida: ${baseRef}` };
  }
  const baseSha = baseRes.output.trim();
  const mergeRes = runGitCommand(['merge-base', baseSha, headSha], repositoryRoot);
  if (!mergeRes.ok || !mergeRes.output.trim()) {
    return { ok: false, baseSha, mergeBaseSha: null, headSha, error: `Não foi possível calcular merge-base entre '${baseRef}' e HEAD.` };
  }
  return { ok: true, baseSha, mergeBaseSha: mergeRes.output.trim(), headSha, error: null };
}

export function evaluateCiReceipt({ repositoryRoot, receiptPath, headSha }) {
  if (!receiptPath) return { stage: null, receiptMeta: null, unverified: [...ciUnverifiedBase] };
  const absReceipt = isAbsolute(receiptPath) ? receiptPath : resolve(repositoryRoot, receiptPath);
  const readRes = readSafeJson(absReceipt, { repositoryRoot: null });
  if (readRes.status !== 'OK') {
    return {
      stage: {
        name: 'ci_receipt',
        ok: false,
        failCode: 'CI_RECEIPT_INVALID',
        summary: 'recibo ausente, symlink ou JSON inválido',
        fixHint: `Gere um recibo válido com '${aegisCommand} report --json > receipt.json' no commit HEAD atual e reexecute --ci.`,
        details: [`Falha ao ler recibo '${receiptPath}' (${readRes.status}).`],
      },
      receiptMeta: { path: receiptPath, verified: false, code: 'CI_RECEIPT_INVALID' },
      unverified: [...ciUnverifiedBase],
    };
  }
  const validation = validateCheckReceipt({
    receipt: readRes.value,
    headSha,
    architectureDigest: computeArchitectureDigest(repositoryRoot),
    headTreeSha: resolveHeadTreeSha(repositoryRoot),
  });
  return {
    stage: {
      name: 'ci_receipt',
      ok: validation.ok,
      failCode: 'CI_RECEIPT_INVALID',
      summary: validation.ok ? 'recibo válido para HEAD e ARCHITECTURE.md' : 'recibo inválido ou divergente',
      fixHint: validation.fixHint,
      details: validation.details,
    },
    receiptMeta: validation.ok
      ? { path: receiptPath, ...validation.summary }
      : { path: receiptPath, verified: false, code: validation.code },
    unverified: validation.unverified,
  };
}

export function buildCiMetaAndWarning({ baseRef, resolved, warnOnly, receiptState }) {
  return {
    ci: {
      mode: 'ci',
      baseRef,
      baseSha: resolved.baseSha,
      mergeBaseSha: resolved.mergeBaseSha,
      headSha: resolved.headSha,
      warnOnly,
      receipt: receiptState.receiptMeta,
      unverified: receiptState.unverified,
    },
    warning: receiptState.receiptMeta?.verified
      ? 'Modo CI com recibo (Opção A): vínculo com HEAD e ARCHITECTURE.md validado como evidência local de não-deriva; autoridade do selo humano local continua fora de prova criptográfica e depende da revisão no PR.'
      : 'Modo CI stateless (Opção A — autoridade de CI cobre diff/escopo/regras/testes do repo): não verifica contrato selado, mapeamento AC -> teste, revisão S4.1 nem autoridade do selo humano local.',
  };
}

export function loadCiDiffContext({ repositoryRoot, baseRef, warnOnly }) {
  const fail = (resolved, detail) => ({
    ok: false,
    stage: {
      name: 'ci_base', ok: false, failCode: 'CI_BASE_REF_INVALID',
      summary: 'referência --base inválida ou indisponível',
      fixHint: 'Informe uma ref/branch/SHA existente em --base <ref> (ex.: origin/main).',
      details: [detail],
    },
    ci: {
      mode: 'ci', baseRef, baseSha: resolved.baseSha, mergeBaseSha: resolved.mergeBaseSha,
      headSha: resolved.headSha, warnOnly, receipt: null, unverified: [...ciUnverifiedBase],
    },
  });
  const resolved = resolveCiBaseAndHead(repositoryRoot, baseRef);
  if (!resolved.ok || !resolved.mergeBaseSha || !resolved.headSha) {
    return fail(resolved, resolved.error ?? 'Referência --base inválida.');
  }
  const diffRes = runGitCommand(
    ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', resolved.mergeBaseSha, resolved.headSha],
    repositoryRoot,
    { trimOutput: false },
  );
  if (!diffRes.ok) {
    return fail(resolved, 'Falha ao coletar diff git entre merge-base e HEAD.');
  }
  return {
    ok: true,
    resolved: { baseSha: resolved.baseSha, mergeBaseSha: resolved.mergeBaseSha, headSha: resolved.headSha },
    changedEntries: parseGitNameStatusZ(diffRes.output),
  };
}

export function buildCiScopeStage({ baseRef, changedProductCount, violations, rootsLabel }) {
  const scopeOk = violations.length === 0;
  return {
    name: 'scope',
    ok: scopeOk,
    failCode: 'SCOPE_VIOLATION',
    summary: scopeOk
      ? `${changedProductCount} arquivo(s) de produto em ${baseRef}..HEAD (${rootsLabel})`
      : `${violations.length} violação(ões) de fronteira em ${baseRef}..HEAD`,
    fixHint: scopeOk ? null : 'Reverta alterações fora da fronteira/protegidos ou autorize explicitamente via --allow-outside.',
    details: violations,
  };
}

export function createTestReportSlot(repositoryRoot, ci) {
  if (!ci) return { reportPath: resolve(repositoryRoot, '.harness/runtime/test-report.json'), cleanup: () => {} };
  const dir = mkdtempSync(join(tmpdir(), 'aegis-ci-test-'));
  return { reportPath: resolve(dir, 'test-report.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function trustSummaryLine(trust) {
  if (!trust || typeof trust !== 'object') return null;
  const mech = trust.mechanical?.check ?? 'UNVERIFIED';
  const seal = trust.attestations?.contractSeal ?? 'UNVERIFIED';
  const s41 = trust.attestations?.reviewS4_1 ?? 'UNVERIFIED';
  const overall = trust.overall ?? 'UNVERIFIED';
  const scope = trust.authorityScope ?? 'LOCAL_NON_DRIFT';
  return `- confiança [${scope}]: geral=${overall} · mecânico(check)=${mech} · atestados(selo=${seal}, S4.1=${s41})`;
}

function contractSummaryLine(report) {
  if (!report.contract.present) return '- contrato: ausente';
  const risk = report.contract.risk === 'high' ? 'alto' : 'normal';
  const seal = report.trust?.attestations?.contractSeal ?? (report.contract.sealed ? 'ATTESTED' : 'UNVERIFIED');
  return `- contrato: presente (risco ${risk}, selo: ${seal})`;
}

export function formatCheckReportSummary(report) {
  const lines = ['[AEGIS][REPORT]'];
  lines.push(report.head
    ? `- HEAD ${report.head.sha.slice(0, 12)} ${report.head.subject ?? ''} (${report.head.files.length} arquivo(s))`
    : '- HEAD ausente (sem commit ou fora de repo git)');
  lines.push(`- working tree: ${report.workingTreeClean ? 'limpa' : 'com alterações'}`);
  const trustLine = trustSummaryLine(report.trust);
  if (trustLine) lines.push(trustLine);
  lines.push(contractSummaryLine(report));
  lines.push(...lastCheckLines(report.lastCheck), reviewLine(report.review));
  const breaking = Number.isInteger(report.apiSurface?.breakingCount) ? report.apiSurface.breakingCount : 0;
  const digest = typeof report.reportDigest === 'string' ? ` · reportDigest ${report.reportDigest.slice(0, 12)}` : '';
  lines.push(`- quebras de API não reconhecidas: ${breaking} · bruto: ${aegisCommand} report --json${digest}`);
  return `${lines.join('\n')}\n`;
}

function escapeMdCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ').trim();
}

function formatMdCodeOrFallback(value, fallback = 'ausente') {
  return typeof value === 'string' && value.length > 0 ? `\`${escapeMdCell(value)}\`` : fallback;
}

function formatMdContractValue(contract) {
  if (!contract?.present) return 'ausente';
  const riskLabel = contract.risk === 'high' ? 'alto' : 'normal';
  const sealLabel = contract.sealed ? 'selado' : 'não selado';
  const digestPart = contract.digest ? ` · digest \`${contract.digest}\`` : '';
  return `presente (risco ${riskLabel}, ${sealLabel}${digestPart})`;
}

function formatMdReviewValue(review) {
  if (!review) return 'sem carimbo';
  const by = review.reviewerId ? ` por \`${escapeMdCell(review.reviewerId)}\`` : '';
  const digest = review.reviewDigest ? ` · digest \`${escapeMdCell(review.reviewDigest)}\`` : '';
  return `${escapeMdCell(review.verdict ?? '?')}${by}${digest}`;
}

function formatMdLastCheckValue(lastCheck) {
  if (!lastCheck) return 'sem carimbo';
  const schema = escapeMdCell(lastCheck.schema ?? '?');
  const digest = lastCheck.stateDigest ? `\`${escapeMdCell(lastCheck.stateDigest)}\`` : 'ausente';
  const tree = lastCheck.treeSha ? ` · tree \`${escapeMdCell(lastCheck.treeSha)}\`` : '';
  return `${schema} · digest ${digest}${tree}`;
}

function formatMdScenarioTraceSection(lastCheck) {
  const trace = Array.isArray(lastCheck?.scenarioTrace) ? lastCheck.scenarioTrace : [];
  if (trace.length === 0) {
    return ['### Rastreabilidade AC -> Teste', '', 'Nenhum rastreamento `AC -> teste` registrado no último check.'];
  }
  const rows = trace.map((item) => (
    `| \`${escapeMdCell(item.id)}\` | ${escapeMdCell(item.status ?? '?')} | \`${escapeMdCell(item.file)}\` | ${escapeMdCell(item.title ?? '')} |`
  ));
  return [
    '### Rastreabilidade AC -> Teste',
    '',
    '| Cenário | Status | Arquivo | Teste |',
    '| --- | --- | --- | --- |',
    ...rows,
  ];
}

function buildApiSurfaceMdRows(added, removed, kindChanged, signatureChanged = []) {
  return [
    ...added.map((item) => `| Adicionado | \`${escapeMdCell(item.file)}\` | \`${escapeMdCell(item.name)}\` | ${escapeMdCell(item.kind)} |`),
    ...removed.map((item) => `| Removido | \`${escapeMdCell(item.file)}\` | \`${escapeMdCell(item.name)}\` | ${escapeMdCell(item.kind)} |`),
    ...kindChanged.map((item) => `| Tipo alterado | \`${escapeMdCell(item.file)}\` | \`${escapeMdCell(item.name)}\` | ${escapeMdCell(`${item.beforeKind} -> ${item.afterKind}`)} |`),
    ...signatureChanged.map((item) => `| Contrato alterado | \`${escapeMdCell(item.file)}\` | \`${escapeMdCell(item.name)}\` | ${escapeMdCell((item.changes ?? []).join(', '))} |`),
  ];
}

function formatMdApiSurfaceSection(apiSurface) {
  const heading = '### Superfície de API (Exports)';
  if (!apiSurface?.baseRef) {
    return [heading, '', 'Sem referência base para comparação de superfície de API.'];
  }
  const added = Array.isArray(apiSurface.added) ? apiSurface.added : [];
  const removed = Array.isArray(apiSurface.removed) ? apiSurface.removed : [];
  const kindChanged = Array.isArray(apiSurface.kindChanged) ? apiSurface.kindChanged : [];
  const signatureChanged = Array.isArray(apiSurface.signatureChanged) ? apiSurface.signatureChanged : [];
  const rows = buildApiSurfaceMdRows(added, removed, kindChanged, signatureChanged);
  const shortBase = escapeMdCell(apiSurface.baseRef.slice(0, 12));
  const analyzed = apiSurface.filesAnalyzed ?? 0;
  if (rows.length === 0) {
    return [heading, '', `Nenhuma alteração na superfície pública de exports (${analyzed} arquivo(s) analisado(s) contra \`${shortBase}\`).`];
  }
  return [
    heading,
    '',
    `Base: \`${shortBase}\` · arquivos analisados: ${analyzed} · quebras não reconhecidas: ${apiSurface.breakingCount ?? 0} · reconhecidas: ${apiSurface.acknowledgedCount ?? 0}`,
    '',
    '| Mudança | Arquivo | Símbolo | Detalhe |',
    '| --- | --- | --- | --- |',
    ...rows,
  ];
}

function mdTrustCell(value, fallback) {
  return escapeMdCell(typeof value === 'string' && value.length > 0 ? value : fallback);
}

function formatMdTrustRows(trust) {
  if (!trust || typeof trust !== 'object') return [];
  const mech = trust.mechanical ?? {};
  const att = trust.attestations ?? {};
  return [
    `| Confiança geral | \`${mdTrustCell(trust.overall, 'UNVERIFIED')}\` (escopo \`${mdTrustCell(trust.authorityScope, 'LOCAL_NON_DRIFT')}\` — Opção A) |`,
    `| Prova mecânica (check) | \`${mdTrustCell(mech.check, 'UNVERIFIED')}\` |`,
    `| Atestados locais | selo: \`${mdTrustCell(att.contractSeal, 'UNVERIFIED')}\` · S4.1: \`${mdTrustCell(att.reviewS4_1, 'UNVERIFIED')}\` · S4.2: \`${mdTrustCell(att.reviewS4_2, 'NOT_REQUIRED')}\` |`,
  ];
}

export function formatCheckReportMarkdown(report) {
  const headText = report.head
    ? `\`${report.head.sha.slice(0, 12)}\` ${escapeMdCell(report.head.subject ?? '')} (${report.head.files.length} arquivo(s))`
    : 'ausente';
  const limits = Array.isArray(report.limits) && report.limits.length > 0
    ? report.limits
    : ['Sem metadados adicionais de limites registrados.'];
  const lines = [
    '## Aegis Review Packet',
    '',
    '| Campo | Valor |',
    '| --- | --- |',
    `| HEAD | ${headText} |`,
    `| Working tree | ${report.workingTreeClean ? 'limpa' : 'com alterações'} |`,
    ...formatMdTrustRows(report.trust),
    `| Contrato | ${formatMdContractValue(report.contract)} |`,
    `| ARCHITECTURE.md | ${formatMdCodeOrFallback(report.architectureDigest)} |`,
    `| Revisão S4.1 | ${formatMdReviewValue(report.review)} |`,
    `| Último check | ${formatMdLastCheckValue(report.lastCheck)} |`,
    `| Report digest | ${formatMdCodeOrFallback(report.reportDigest)} |`,
    '',
    ...formatMdScenarioTraceSection(report.lastCheck),
    '',
    ...formatMdApiSurfaceSection(report.apiSurface),
    '',
    '### Limites explícitos',
    '',
    ...limits.map((item) => `- ${escapeMdCell(item)}`),
    '',
    `Bruto (JSON completo, fonte deste resumo): \`${aegisCommand} report --json\`.`,
  ];
  return `${lines.join('\n')}\n`;
}
