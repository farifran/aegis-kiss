import { readlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalDigest, compareCodeUnits, sha256 } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { resolveGitHeadSha, validateContractStamp } from './contract_verifier.mjs';
import { isHarnessRuntimePath, parseGitPorcelainZ, runGitCommand, runGitStatusPorcelain } from './review_delta.mjs';
import {
  defaultMaxDirtyDigestBytes,
  defaultMaxSafeReadBytes,
  readSafeFileBytes,
  readSafeJson,
  removeSafePath,
  resolveSafePathInRoot,
  writeFileAtomicSafe,
} from './safe_fs.mjs';
import { resolveSourceRoots } from './workspace_observer.mjs';

const lastCheckStampSchema = 'aegis.check_pass.v2';

function formatAuditHeaderLines(audit) {
  if (audit.eslint.status === 'ok') {
    return [`[AEGIS][AUDIT] ${audit.summary.filesAnalyzed} arquivo(s) JS/TS · eslint: ${audit.summary.errors} erro(s), ${audit.summary.warnings} aviso(s) · static_checks: ${audit.summary.staticViolations} violação(ões)`];
  }
  const lines = [`[AEGIS][AUDIT] eslint: ${audit.eslint.status} (${audit.eslint.reason ?? 'indisponível'}) · static_checks: ${audit.summary.staticViolations} violação(ões)`];
  if (audit.eslint.fixHint) {
    lines.push(`- Ação [${audit.eslint.code ?? 'AUDIT_ESLINT_UNAVAILABLE'}]: ${audit.eslint.fixHint}`);
  }
  return lines;
}

function formatAuditStaticLines(violations, limit) {
  const lines = violations.slice(0, limit).map((violation) => `- static_checks: ${violation}`);
  if (violations.length > limit) {
    lines.push(`- static_checks: ... +${violations.length - limit} violação(ões)`);
  }
  return lines;
}

/**
 * Formata resumo compacto da auditoria somente-leitura para saída CLI.
 * @param {{
 *   summary: { filesAnalyzed: number, errors: number, warnings: number, staticViolations: number },
 *   staticChecks: { violations: string[] },
 *   eslint: {
 *     status: string,
 *     reason?: string | null,
 *     code?: string | null,
 *     fixHint?: string | null,
 *     byRule: Array<{ ruleId: string, errors: number, warnings: number }>,
 *     byFile: Array<{ file: string, errors: number, warnings: number }>,
 *   },
 * } | null} audit
 * @param {{ maxItems?: number }} [options]
 */
export function formatProjectAuditSummary(audit, { maxItems = 5 } = {}) {
  if (!audit) return [];
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 5;
  const lines = formatAuditHeaderLines(audit);
  if (audit.eslint.byRule.length > 0) {
    lines.push(`- Top regras: ${audit.eslint.byRule.slice(0, limit).map((r) => `${r.ruleId} (${r.errors}E/${r.warnings}W)`).join(', ')}`);
  }
  if (audit.eslint.byFile.length > 0) {
    lines.push(`- Top arquivos: ${audit.eslint.byFile.slice(0, limit).map((f) => `${f.file} (${f.errors}E/${f.warnings}W)`).join(', ')}`);
  }
  lines.push(...formatAuditStaticLines(audit.staticChecks.violations, limit));
  return lines;
}

function safeFileContentDigest(absPath, repositoryRoot) {
  const readRes = readSafeFileBytes(absPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (readRes.status === 'MISSING') return null;
  if (readRes.status !== 'OK' || readRes.bytes === null) return undefined;
  return sha256(readRes.bytes);
}

function computeDirtyEntryDigest(repositoryRoot, relPath, maxDirtyBytes) {
  const resolved = resolveSafePathInRoot(relPath, repositoryRoot, { allowLeafSymlink: true });
  if (!resolved.ok || !resolved.canonicalPath) return undefined;
  if (resolved.isLeafSymlink) {
    try {
      return `SYMLINK:${readlinkSync(resolved.canonicalPath)}`;
    } catch {
      return undefined;
    }
  }
  const readRes = readSafeFileBytes(resolved.canonicalPath, { repositoryRoot, maxBytes: maxDirtyBytes });
  return readRes.status === 'OK' && readRes.bytes !== null ? sha256(readRes.bytes) : undefined;
}

function collectDirtyEntryDigests(repositoryRoot, entries, maxDirtyBytes) {
  const dirtyEntries = [];
  for (const { path: relPath, deleted } of entries) {
    if (isHarnessRuntimePath(relPath)) continue;
    let contentDigest = null;
    if (!deleted) {
      const digest = computeDirtyEntryDigest(repositoryRoot, relPath, maxDirtyBytes);
      if (digest === undefined) return null;
      contentDigest = digest;
    }
    dirtyEntries.push({ path: relPath, deleted, contentDigest });
  }
  dirtyEntries.sort((a, b) => compareCodeUnits(a.path, b.path));
  return dirtyEntries;
}

function computeStagedIndexDigest(repositoryRoot) {
  const res = runGitCommand(['ls-files', '--stage', '-z'], repositoryRoot, { trimOutput: false });
  if (!res.ok) return null;
  const entries = [];
  for (const record of res.output.split('\0').filter(Boolean)) {
    const match = record.match(/^(\d+) ([0-9a-f]+) (\d+)\t([\s\S]+)$/u);
    if (!match || Number(match[3]) !== 0) return null;
    entries.push({ mode: match[1], blobSha: match[2], path: match[4] });
  }
  return canonicalDigest(entries);
}

/**
 * Calcula um fingerprint determinístico e fail-closed do estado verificado por `aegis check`
 * (HEAD, index staged, working tree + conteúdo de arquivos alterados/untracked, contrato, selo e configs).
 * Retorna `null` se qualquer pré-condição estiver ausente/inválida, forçando reexecução.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath: string,
 *   maxDirtyBytes?: number | undefined,
 * }} options
 */
export function computeCheckStateFingerprint({
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  maxDirtyBytes = defaultMaxDirtyDigestBytes,
}) {
  const headSha = resolveGitHeadSha(repositoryRoot);
  if (!headSha) return null;

  const contractDigest = safeFileContentDigest(contractPath, repositoryRoot);
  const stampDigest = safeFileContentDigest(contractVerifiedPath, repositoryRoot);
  if (!contractDigest || !stampDigest) return null;

  const projectConfigDigest = safeFileContentDigest(resolve(repositoryRoot, '.harness/config/project.json'), repositoryRoot);
  const eslintConfigDigest = safeFileContentDigest(resolve(repositoryRoot, 'eslint.config.js'), repositoryRoot);
  if (projectConfigDigest === undefined || eslintConfigDigest === undefined) return null;

  let sourceRoots;
  try {
    sourceRoots = resolveSourceRoots(repositoryRoot);
  } catch {
    return null;
  }

  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok) return null;

  const dirtyEntries = collectDirtyEntryDigests(repositoryRoot, parseGitPorcelainZ(statusRes.output).entries, maxDirtyBytes);
  const stagedIndexDigest = computeStagedIndexDigest(repositoryRoot);
  if (!dirtyEntries || !stagedIndexDigest) return null;

  return canonicalDigest({
    schema: lastCheckStampSchema,
    headSha,
    sourceRoots,
    contractDigest,
    stampDigest,
    projectConfigDigest,
    eslintConfigDigest,
    dirtyEntries,
    stagedIndexDigest,
  });
}

function normalizeScenarioTrace(trace) {
  if (!Array.isArray(trace)) return [];
  return trace.filter((e) => e && /^AC-\d+(?:-\d+)?$/u.test(e.id) && e.status === 'passed'
    && typeof e.file === 'string' && e.file.length <= 512 && typeof e.title === 'string' && e.title.length <= 512)
    .slice(0, 100).map(({ id, status, file, title }) => ({ id, status, file, title }));
}

export async function writeCheckPassStamp({
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  stampPath,
  scenarioTrace = [],
  maxDirtyBytes = defaultMaxDirtyDigestBytes,
}) {
  const checkedStamp = resolveSafePathInRoot(stampPath, repositoryRoot);
  if (!checkedStamp.ok) {
    throw new Error('unsafe_last_check_stamp_symlink');
  }
  const stateDigest = computeCheckStateFingerprint({
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    maxDirtyBytes,
  });
  if (!stateDigest) return false;
  const trace = normalizeScenarioTrace(scenarioTrace);
  await writeFileAtomicSafe(
    stampPath,
    `${JSON.stringify({ schema: lastCheckStampSchema, stateDigest, ...(trace.length ? { scenarioTrace: trace } : {}) }, null, 2)}\n`,
    { repositoryRoot, unsafeError: 'unsafe_last_check_stamp_symlink' },
  );
  return true;
}

/**
 * @param {string} stampPath
 * @param {{ repositoryRoot?: string | null | undefined }} [options]
 */
export function clearCheckPassStamp(stampPath, { repositoryRoot = undefined } = {}) {
  removeSafePath(stampPath, { repositoryRoot, throwOnUnsafe: false });
}

function readFreshCheckPassStamp(options) {
  const readRes = readSafeJson(options.stampPath, { repositoryRoot: options.repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (readRes.status !== 'OK') return null;
  const parsed = readRes.value;
  if (parsed?.schema !== lastCheckStampSchema || typeof parsed.stateDigest !== 'string' || !parsed.stateDigest) return null;
  const currentDigest = computeCheckStateFingerprint(options);
  return currentDigest !== null && currentDigest === parsed.stateDigest ? parsed : null;
}

export function hasFreshCheckPassStamp(options) {
  return readFreshCheckPassStamp(options) !== null;
}

/** Mapa AC -> folha aprovada do último check, só enquanto o fingerprint segue fresco. */
export function readFreshScenarioTrace(options) {
  const stamp = readFreshCheckPassStamp(options);
  if (!stamp) return null;
  const trace = normalizeScenarioTrace(stamp.scenarioTrace);
  return trace.length > 0 ? trace : null;
}

function classifyStagedStatus(output) {
  const result = { hasStaged: false, hasUnstaged: false, unmergedPath: null, stagedRuntimePath: null };
  for (const { path, status } of parseGitPorcelainZ(output).entries) {
    const staged = ![' ', '?'].includes(status[0]);
    if (isHarnessRuntimePath(path)) {
      if (staged) result.stagedRuntimePath ??= path;
      continue;
    }
    if (/^(?:DD|AA|U.|.U)$/u.test(status)) result.unmergedPath ??= path;
    result.hasStaged ||= staged;
    result.hasUnstaged ||= status[1] !== ' ' || status[0] === '?';
  }
  return result;
}

export function verifyStagedCheckPass({
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  stampPath,
  maxDirtyBytes = defaultMaxDirtyDigestBytes,
}) {
  const fail = (code, reason, fixHint) => ({ ok: false, code, reason, fixHint });
  const stampCheck = validateContractStamp({ repositoryRoot, contractPath, stampPath: contractVerifiedPath });
  if (!stampCheck.ok) return fail('STAGED_CONTRACT_INVALID', stampCheck.reason, 'Revalide o contrato antes de commitar.');
  const statusRes = runGitStatusPorcelain(repositoryRoot);
  if (!statusRes.ok) return fail('STAGED_GIT_UNAVAILABLE', 'Não foi possível ler o index/working tree do Git.', 'Corrija o repositório Git e tente novamente.');
  const { hasStaged, hasUnstaged, unmergedPath, stagedRuntimePath } = classifyStagedStatus(statusRes.output);
  if (unmergedPath) return fail('STAGED_UNMERGED', `Index com conflito não resolvido: ${unmergedPath}`, `Resolva o conflito, faça stage e rode ${aegisCommand} check.`);
  if (stagedRuntimePath) return fail('STAGED_RUNTIME', `Arquivo de runtime staged não pode entrar no commit: ${stagedRuntimePath}`, `Remova .harness/runtime/ do index e rode ${aegisCommand} check.`);
  if (!hasStaged) return fail('STAGED_EMPTY', 'Nenhuma alteração staged para commitar.', `Faça git add das alterações e rode ${aegisCommand} check.`);
  if (hasUnstaged) {
    return fail('STAGED_DIRTY_WORKTREE', 'Há alterações unstaged/untracked fora do runtime; o estado testado pode diferir do commit.', `Faça stage de tudo que entra na entrega e rode ${aegisCommand} check novamente.`);
  }
  if (!hasFreshCheckPassStamp({ repositoryRoot, contractPath, contractVerifiedPath, stampPath, maxDirtyBytes })) {
    return fail('STAGED_CHECK_STALE', `O index atual não corresponde a um ${aegisCommand} check aprovado.`, `Rode ${aegisCommand} check com o index já staged e tente commitar novamente.`);
  }
  return { ok: true, code: 'STAGED_CHECK_PASS', reason: 'Index staged corresponde exatamente ao último check aprovado.', fixHint: null };
}

function formatCheckHeader(report) {
  if (!report.ci) return report.ok ? '[AEGIS][CHECK] PASS' : '[AEGIS][CHECK] FAIL';
  if (report.ok) return '[AEGIS][CHECK][CI] PASS';
  return report.ci.warnOnly
    ? '[AEGIS][CHECK][CI] WARN-ONLY (FAIL observado; exit 0)'
    : '[AEGIS][CHECK][CI] FAIL';
}

function formatCheckPass(report) {
  const steps = report.results.map((step) => `${step.name}: ${step.summary}`).join(' · ');
  const warnings = (report.warnings ?? []).map((warning) => `- AVISO: ${warning}`);
  return [`${formatCheckHeader(report)}${steps ? ` — ${steps}` : ''}`, ...warnings].join('\n') + '\n';
}

export function formatCheckReport(report) {
  if (report.ok) return formatCheckPass(report);
  const lines = [formatCheckHeader(report)];
  for (const step of report.results) {
    lines.push(`- ${step.name}: ${step.ok ? 'PASS' : 'FAIL'} (${step.summary})`);
    if (!step.ok && step.details.length > 0) {
      for (const detail of step.details) {
        lines.push(`  ${detail}`);
      }
    }
    if (!step.ok && step.fixHint) {
      lines.push(`  Ação [${step.code ?? 'CHECK_FAILED'}]: ${step.fixHint}`);
    }
  }
  for (const warning of report.warnings ?? []) {
    lines.push(`- AVISO: ${warning}`);
  }
  return `${lines.join('\n')}\n`;
}
