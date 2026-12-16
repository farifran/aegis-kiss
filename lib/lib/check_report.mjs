import { resolve } from 'node:path';
import { computeArchitectureDigest } from './architecture_rules.mjs';
import { canonicalDigest, isPlainObject } from './canonical_json.mjs';
import {
  computeContractDigest,
  extractContractRisk,
  readSafeContractText,
  validateContractStamp,
} from './contract_verifier.mjs';
import { runGitCommand } from './review_delta.mjs';
import { readSafeJson } from './safe_fs.mjs';
import { aegisCommand } from './command_name.mjs';

function git(repositoryRoot, args) {
  const res = runGitCommand(args, repositoryRoot);
  return res.ok ? res.output.trim() : null;
}

function readStamp(path, repositoryRoot) {
  const res = readSafeJson(path, { repositoryRoot });
  return res.status === 'OK' && res.value && typeof res.value === 'object' ? res.value : null;
}

function strOrNull(value) {
  return typeof value === 'string' ? value : null;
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
  const filesRaw = git(repositoryRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', 'HEAD']);
  return {
    sha,
    subject: git(repositoryRoot, ['log', '-1', '--format=%s']),
    files: filesRaw ? filesRaw.split('\n').filter(Boolean) : [],
  };
}

function buildContractSummary({ repositoryRoot, contractPath, contractVerifiedPath }) {
  const contract = readSafeContractText(contractPath, { repositoryRoot });
  if (contract.status !== 'OK') {
    return { present: false, risk: null, digest: null, sealed: false, baseCommitSha: null };
  }
  const stamp = validateContractStamp({ repositoryRoot, contractPath, stampPath: contractVerifiedPath });
  return {
    present: true,
    risk: extractContractRisk(contract.text).risk,
    digest: computeContractDigest(contract.text),
    sealed: stamp.ok,
    baseCommitSha: stamp.ok ? stamp.baseCommitSha : null,
  };
}

function buildReportLimits({ contractSummary, lastCheck }) {
  const limits = [
    'O carimbo de último check é pré-commit e não comprova correspondência criptográfica direta com o commit em HEAD.',
    'O selo humano local atua como controle anti-atalho no processo local; a autoridade de merge depende de revisão/CI fora do agente.',
  ];
  if (!contractSummary.sealed || !lastCheck) {
    limits.push('Sem contrato selado ou carimbo de último check: rastreabilidade AC -> teste não verificada.');
  }
  return limits;
}

/**
 * Resumo auditável pós-commit: só fatos lidos de Git e dos carimbos locais.
 * Não afirma que o carimbo do check corresponde ao HEAD (o fingerprint é
 * pré-commit e fica stale por desenho após commitar); expõe digests e trace.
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
  const contractSummary = buildContractSummary({ repositoryRoot, contractPath, contractVerifiedPath });
  const lastCheck = checkStamp
    ? { schema: strOrNull(checkStamp.schema), stateDigest: strOrNull(checkStamp.stateDigest), scenarioTrace: summarizeTrace(checkStamp.scenarioTrace) }
    : null;
  const payload = {
    schema: 'aegis.report.v1',
    head: summarizeHead(repositoryRoot),
    workingTreeClean: git(repositoryRoot, ['status', '--porcelain']) === '',
    architectureDigest: computeArchitectureDigest(repositoryRoot),
    contract: contractSummary,
    lastCheck,
    review: reviewStamp
      ? { verdict: strOrNull(reviewStamp.verdict), reviewerId: strOrNull(reviewStamp.reviewerId), reviewDigest: strOrNull(reviewStamp.reviewDigest) }
      : null,
    limits: buildReportLimits({ contractSummary, lastCheck }),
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

function verifyReceiptDigestIntegrity(receipt) {
  if (typeof receipt.reportDigest !== 'string') return true;
  const payload = Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== 'reportDigest'));
  return canonicalDigest(payload) === receipt.reportDigest;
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

function computeReceiptUnverified(receipt) {
  const unverified = [];
  const contract = isPlainObject(receipt.contract) ? receipt.contract : null;
  const lastCheck = isPlainObject(receipt.lastCheck) ? receipt.lastCheck : null;
  const review = isPlainObject(receipt.review) ? receipt.review : null;
  if (!contract?.sealed) unverified.push('contract_seal');
  if (!Array.isArray(lastCheck?.scenarioTrace) || lastCheck.scenarioTrace.length === 0) unverified.push('ac_test_mapping');
  if (review?.verdict !== 'PASS' && review?.verdict !== 'SKIP') unverified.push('review_s4_1');
  unverified.push('local_human_seal_authority');
  return unverified;
}

/**
 * Fonte única de validação de recibos `aegis.report.v1` em modo CI stateless.
 * @param {{ receipt: unknown, headSha: string, architectureDigest: string | null }} options
 */
export function validateCheckReceipt({ receipt, headSha, architectureDigest }) {
  if (!isPlainObject(receipt) || receipt.schema !== 'aegis.report.v1') {
    return failReceipt('Recibo inválido: schema esperado aegis.report.v1.');
  }
  if (!verifyReceiptDigestIntegrity(receipt)) {
    return failReceipt('Recibo adulterado: reportDigest não corresponde ao conteúdo.');
  }
  const receiptHead = isPlainObject(receipt.head) ? strOrNull(receipt.head.sha) : null;
  if (!receiptHead || receiptHead !== headSha) {
    return failReceipt(`Recibo divergente do HEAD atual (${receiptHead ? receiptHead.slice(0, 12) : 'ausente'} !== ${headSha.slice(0, 12)}).`);
  }
  const archErr = checkReceiptArchitectureMatch(strOrNull(receipt.architectureDigest), architectureDigest);
  if (archErr) return failReceipt(archErr);
  const lastCheck = isPlainObject(receipt.lastCheck) ? receipt.lastCheck : null;
  const stateDigest = lastCheck ? strOrNull(lastCheck.stateDigest) : null;
  if (!stateDigest || !stateDigest.trim()) {
    return failReceipt('Recibo sem carimbo válido de último check (lastCheck.stateDigest ausente).');
  }
  const contract = isPlainObject(receipt.contract) ? receipt.contract : null;
  const review = isPlainObject(receipt.review) ? receipt.review : null;
  const scenarioCount = Array.isArray(lastCheck?.scenarioTrace) ? lastCheck.scenarioTrace.length : 0;
  return {
    ok: true,
    code: 'PASS',
    reason: 'Recibo compatível com HEAD e ARCHITECTURE.md.',
    fixHint: null,
    details: [],
    summary: {
      verified: true,
      reportDigest: strOrNull(receipt.reportDigest),
      contractSealed: Boolean(contract?.sealed),
      contractDigest: strOrNull(contract?.digest),
      reviewVerdict: strOrNull(review?.verdict),
      scenarioCount,
    },
    unverified: computeReceiptUnverified(receipt),
  };
}

function lastCheckLines(lastCheck) {
  if (!lastCheck) return [`- último check: sem carimbo (rode ${aegisCommand} check antes de commitar)`];
  const acs = lastCheck.scenarioTrace.map((e) => e.id).join(', ') || 'nenhum';
  return [
    `- último check: carimbo ${lastCheck.schema ?? '?'} digest ${lastCheck.stateDigest?.slice(0, 12) ?? '?'} · AC aprovados: ${acs}`,
    '- nota: o carimbo é pré-commit; este relatório não afirma correspondência com o HEAD.',
  ];
}

function reviewLine(review) {
  if (!review) return '- revisão S4.1: sem carimbo';
  const by = review.reviewerId ? ` por ${review.reviewerId}` : '';
  const digest = review.reviewDigest ? ` digest ${review.reviewDigest.slice(0, 12)}` : '';
  return `- revisão S4.1: ${review.verdict ?? '?'}${by}${digest}`;
}

export function formatCheckReportSummary(report) {
  const lines = ['[AEGIS][REPORT]'];
  lines.push(report.head
    ? `- HEAD ${report.head.sha.slice(0, 12)} ${report.head.subject ?? ''} (${report.head.files.length} arquivo(s))`
    : '- HEAD ausente (sem commit ou fora de repo git)');
  lines.push(`- working tree: ${report.workingTreeClean ? 'limpa' : 'com alterações'}`);
  lines.push(report.contract.present
    ? `- contrato: presente (risco ${report.contract.risk === 'high' ? 'alto' : 'normal'})`
    : '- contrato: ausente');
  lines.push(...lastCheckLines(report.lastCheck), reviewLine(report.review));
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
  return `${schema} · digest ${digest}`;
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
    `| Contrato | ${formatMdContractValue(report.contract)} |`,
    `| ARCHITECTURE.md | ${formatMdCodeOrFallback(report.architectureDigest)} |`,
    `| Revisão S4.1 | ${formatMdReviewValue(report.review)} |`,
    `| Último check | ${formatMdLastCheckValue(report.lastCheck)} |`,
    `| Report digest | ${formatMdCodeOrFallback(report.reportDigest)} |`,
    '',
    ...formatMdScenarioTraceSection(report.lastCheck),
    '',
    '### Limites explícitos',
    '',
    ...limits.map((item) => `- ${escapeMdCell(item)}`),
  ];
  return `${lines.join('\n')}\n`;
}
