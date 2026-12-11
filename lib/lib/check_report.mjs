import { spawnSync } from 'node:child_process';
import { extractContractRisk, readSafeContractText } from './contract_verifier.mjs';
import { readSafeJson } from './safe_fs.mjs';
import { aegisCommand } from './command_name.mjs';

function git(repositoryRoot, args) {
  const res = spawnSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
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

/**
 * Resumo auditável pós-commit: só fatos lidos de Git e dos carimbos locais.
 * Não afirma que o carimbo do check corresponde ao HEAD (o fingerprint é
 * pré-commit e fica stale por desenho após commitar); expõe digest e trace.
 * @param {{ repositoryRoot: string, contractPath: string, lastCheckPath: string, reviewStampPath: string }} options
 */
export function buildCheckReport({ repositoryRoot, contractPath, lastCheckPath, reviewStampPath }) {
  const checkStamp = readStamp(lastCheckPath, repositoryRoot);
  const reviewStamp = readStamp(reviewStampPath, repositoryRoot);
  const contract = readSafeContractText(contractPath, { repositoryRoot });
  return {
    schema: 'aegis.report.v1',
    head: summarizeHead(repositoryRoot),
    workingTreeClean: git(repositoryRoot, ['status', '--porcelain']) === '',
    contract: contract.status === 'OK'
      ? { present: true, risk: extractContractRisk(contract.text).risk }
      : { present: false, risk: null },
    lastCheck: checkStamp
      ? { schema: strOrNull(checkStamp.schema), stateDigest: strOrNull(checkStamp.stateDigest), scenarioTrace: summarizeTrace(checkStamp.scenarioTrace) }
      : null,
    review: reviewStamp
      ? { verdict: strOrNull(reviewStamp.verdict), reviewerId: strOrNull(reviewStamp.reviewerId), reviewDigest: strOrNull(reviewStamp.reviewDigest) }
      : null,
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
