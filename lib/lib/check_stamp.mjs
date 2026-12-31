import { lstatSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { safeComputeArchitectureDigest } from './architecture_rules.mjs';
import { canonicalDigest, compareCodeUnits, sha256 } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { computeContractSemanticDigest } from './contract_json.mjs';
import {
  readSafeContract,
  resolveGitHeadSha,
  validateContractStamp,
} from './contract_verifier.mjs';
import {
  computeStagedTreeSha,
  computeWorktreeTreeSha,
  listCheckWorktreePaths,
  resolveHeadTreeSha,
  runSafeGitCommand,
} from './git_tree.mjs';
import {
  CHECK_PASS_STAMP_SCHEMA,
  CHECK_PASS_VALIDATOR_VERSION,
} from './protocol_manifest.mjs';
import { isHarnessRuntimePath, parseGitPorcelainZ } from './review_delta.mjs';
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

const gitTreeShaPattern = /^[0-9a-f]{40,64}$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/u;

function formatAuditHeaderLines(audit, baseline = false) {
  // Baseline (instalação): foto do que JÁ existia antes do Aegis — apontamento
  // antigo não é erro novo nem bloqueia; sem o rótulo, "301 erros" assusta
  // quem instala e parece dano causado agora (caso Askesis).
  const label = baseline
    ? 'foto inicial (baseline pré-instalação: já existia antes, não é erro novo nem bloqueia)'
    : 'foto atual do repo (não distingue novo de antigo; compare com a baseline da instalação)';
  if (audit.eslint.status === 'ok') {
    return [`[AEGIS][AUDIT] ${label} · ${audit.summary.filesAnalyzed} arquivo(s) JS/TS · eslint: ${audit.summary.errors} apontamento(s) nível erro, ${audit.summary.warnings} aviso(s) · static_checks: ${audit.summary.staticViolations} violação(ões)`];
  }
  const lines = [`[AEGIS][AUDIT] ${label} · eslint: ${audit.eslint.status} (${audit.eslint.reason ?? 'indisponível'}) · static_checks: ${audit.summary.staticViolations} violação(ões)`];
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
 * @param {{ maxItems?: number, baseline?: boolean }} [options]
 */
export function formatProjectAuditSummary(audit, { maxItems = 5, baseline = false } = {}) {
  if (!audit) return [];
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 5;
  const lines = formatAuditHeaderLines(audit, baseline);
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

function resolveStableSourceRoots(repositoryRoot) {
  try {
    return resolveSourceRoots(repositoryRoot);
  } catch {
    return null;
  }
}

// Selo lido uma vez: digest dos bytes e baseCommitSha saem do mesmo snapshot.
function readSealSnapshot(contractVerifiedPath, repositoryRoot) {
  const readRes = readSafeFileBytes(contractVerifiedPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  if (readRes.status === 'MISSING') return { digest: null, baseCommitSha: null };
  if (readRes.status !== 'OK' || readRes.bytes === null) return { digest: undefined, baseCommitSha: null };
  let baseCommitSha = null;
  try {
    const parsed = JSON.parse(readRes.bytes.toString('utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.baseCommitSha === 'string') {
      baseCommitSha = parsed.baseCommitSha;
    }
  } catch {
    baseCommitSha = null;
  }
  return { digest: sha256(readRes.bytes), baseCommitSha };
}

function readContractSemanticDigest(contractPath, repositoryRoot) {
  const contractRead = readSafeContract(contractPath, { repositoryRoot });
  if (contractRead.status !== 'OK' || !contractRead.data) return null;
  return computeContractSemanticDigest(contractRead.data);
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
  let mode;
  try {
    mode = (lstatSync(resolved.canonicalPath).mode & 0o111) !== 0 ? 'x' : 'f';
  } catch {
    return undefined;
  }
  const readRes = readSafeFileBytes(resolved.canonicalPath, { repositoryRoot, maxBytes: maxDirtyBytes });
  return readRes.status === 'OK' && readRes.bytes !== null ? `${mode}:${sha256(readRes.bytes)}` : undefined;
}

function collectDirtyEntryDigests(repositoryRoot, paths, maxDirtyBytes) {
  if (!Number.isInteger(maxDirtyBytes) || maxDirtyBytes <= 0) return null;
  const dirtyEntries = [];
  for (const relPath of paths) {
    if (isHarnessRuntimePath(relPath)) continue;
    const resolved = resolveSafePathInRoot(relPath, repositoryRoot, { allowLeafSymlink: true });
    if (!resolved.ok || !resolved.canonicalPath) return null;
    let exists = true;
    try {
      lstatSync(resolved.canonicalPath);
    } catch {
      exists = false;
    }
    let contentDigest = null;
    if (exists) {
      const digest = computeDirtyEntryDigest(repositoryRoot, relPath, maxDirtyBytes);
      if (digest === undefined) return null;
      contentDigest = digest;
    }
    dirtyEntries.push({ path: relPath, deleted: !exists, contentDigest });
  }
  dirtyEntries.sort((a, b) => compareCodeUnits(a.path, b.path));
  return dirtyEntries;
}

function normalizeMaxDirtyBytes(value) {
  return value === undefined ? defaultMaxDirtyDigestBytes : value;
}

function resolveContextDigests({ contractPath, repositoryRoot, contextHints }) {
  const contractSemanticDigest = contextHints?.contractSemanticDigest
    ?? readContractSemanticDigest(contractPath, repositoryRoot);
  const architectureDigest = contextHints?.architectureDigest
    ?? safeComputeArchitectureDigest(repositoryRoot);
  return contractSemanticDigest && architectureDigest
    ? { contractSemanticDigest, architectureDigest }
    : null;
}

/**
 * @param {{
 *   repositoryRoot: string, contractPath: string, contractVerifiedPath: string,
 *   maxDirtyBytes: number,
 *   contextHints?: { contractSemanticDigest?: string | null, architectureDigest?: string | null } | null,
 * }} options
 */
function buildCheckContextState({
  repositoryRoot, contractPath, contractVerifiedPath, maxDirtyBytes, contextHints = null,
}) {
  const headSha = resolveGitHeadSha(repositoryRoot);
  if (!headSha) return null;
  const digests = resolveContextDigests({ contractPath, repositoryRoot, contextHints });
  if (!digests) return null;
  const { contractSemanticDigest, architectureDigest } = digests;
  const seal = readSealSnapshot(contractVerifiedPath, repositoryRoot);
  const contractStampDigest = seal.digest;
  if (!contractStampDigest) return null;
  const projectConfigDigest = safeFileContentDigest(resolve(repositoryRoot, '.harness/config/project.json'), repositoryRoot);
  const eslintConfigDigest = safeFileContentDigest(resolve(repositoryRoot, 'eslint.config.js'), repositoryRoot);
  if (projectConfigDigest === undefined || eslintConfigDigest === undefined) return null;
  const sourceRoots = resolveStableSourceRoots(repositoryRoot);
  if (!sourceRoots) return null;
  const paths = listCheckWorktreePaths({ repositoryRoot });
  if (!paths) return null;
  const dirtyEntries = collectDirtyEntryDigests(repositoryRoot, paths, maxDirtyBytes);
  if (!dirtyEntries) return null;
  return {
    schema: CHECK_PASS_STAMP_SCHEMA,
    validatorVersion: CHECK_PASS_VALIDATOR_VERSION,
    headSha,
    baseCommitSha: seal.baseCommitSha,
    sourceRoots,
    contractSemanticDigest,
    architectureDigest,
    contractStampDigest,
    projectConfigDigest,
    eslintConfigDigest,
    dirtyEntries,
  };
}

function canonicalStateDigest(context, treeSha) {
  return canonicalDigest({ ...context, treeSha });
}

function buildFullCheckSnapshot({ repositoryRoot, contractPath, contractVerifiedPath, maxDirtyBytes }) {
  const normalizedMaxBytes = normalizeMaxDirtyBytes(maxDirtyBytes);
  const context = buildCheckContextState({ repositoryRoot, contractPath, contractVerifiedPath, maxDirtyBytes: normalizedMaxBytes });
  if (!context) return null;
  const treeSha = computeWorktreeTreeSha({ repositoryRoot, maxDirtyBytes: normalizedMaxBytes });
  if (!treeSha) return null;
  return { context, treeSha, stateDigest: canonicalStateDigest(context, treeSha) };
}

/**
 * Calcula um fingerprint determinístico e fail-closed do estado verificado por `aegis check`
 * (HEAD, árvore Git do working tree, contrato semântico, selo, arquitetura, configs e dirty entries).
 * Retorna `null` se qualquer pré-condição estiver ausente/inválida, forçando reexecução.
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath: string,
 *   maxDirtyBytes?: number,
 * }} options
 */
export function computeCheckStateFingerprint({ repositoryRoot, contractPath, contractVerifiedPath, maxDirtyBytes }) {
  const snapshot = buildFullCheckSnapshot({ repositoryRoot, contractPath, contractVerifiedPath, maxDirtyBytes });
  return snapshot?.stateDigest ?? null;
}

function normalizeScenarioTrace(trace) {
  if (!Array.isArray(trace)) return [];
  return trace.filter((e) => e && typeof e.id === 'string' && /^AC-\d+(?:-\d+)?$/u.test(e.id) && e.status === 'passed'
    && typeof e.file === 'string' && e.file.length <= 512 && typeof e.title === 'string' && e.title.length <= 512)
    .slice(0, 100).map(({ id, status, file, title }) => ({ id, status, file, title }));
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   contractVerifiedPath: string,
 *   stampPath: string,
 *   scenarioTrace?: any[],
 *   maxDirtyBytes?: number,
 *   expectedTreeSha?: string | null,
 * }} options
 */
export async function writeCheckPassStamp({
  repositoryRoot,
  contractPath,
  contractVerifiedPath,
  stampPath,
  scenarioTrace = [],
  maxDirtyBytes = defaultMaxDirtyDigestBytes,
  expectedTreeSha = null,
}) {
  const checkedStamp = resolveSafePathInRoot(stampPath, repositoryRoot);
  if (!checkedStamp.ok) {
    throw new Error('unsafe_last_check_stamp_symlink');
  }
  const snapshot = buildFullCheckSnapshot({
    repositoryRoot,
    contractPath,
    contractVerifiedPath,
    maxDirtyBytes: normalizeMaxDirtyBytes(maxDirtyBytes),
  });
  if (!snapshot) return false;
  if (typeof expectedTreeSha === 'string' && expectedTreeSha.length > 0 && snapshot.treeSha !== expectedTreeSha) {
    return false;
  }
  const trace = normalizeScenarioTrace(scenarioTrace);
  const { context } = snapshot;
  await writeFileAtomicSafe(
    stampPath,
    `${JSON.stringify({
      schema: CHECK_PASS_STAMP_SCHEMA,
      validatorVersion: CHECK_PASS_VALIDATOR_VERSION,
      treeSha: snapshot.treeSha,
      stateDigest: snapshot.stateDigest,
      headSha: context.headSha,
      baseCommitSha: context.baseCommitSha,
      contractSemanticDigest: context.contractSemanticDigest,
      architectureDigest: context.architectureDigest,
      ...(trace.length ? { scenarioTrace: trace } : {}),
    }, null, 2)}\n`,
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

function hasValidCheckStampCore(parsed) {
  return parsed?.schema === CHECK_PASS_STAMP_SCHEMA
    && parsed.validatorVersion === CHECK_PASS_VALIDATOR_VERSION
    && typeof parsed.stateDigest === 'string' && sha256HexPattern.test(parsed.stateDigest)
    && (parsed.scenarioTrace === undefined || Array.isArray(parsed.scenarioTrace));
}

function hasValidCheckStampShape(parsed) {
  return hasValidCheckStampCore(parsed)
    && typeof parsed.treeSha === 'string' && gitTreeShaPattern.test(parsed.treeSha)
    && typeof parsed.contractSemanticDigest === 'string' && sha256HexPattern.test(parsed.contractSemanticDigest)
    && typeof parsed.architectureDigest === 'string' && sha256HexPattern.test(parsed.architectureDigest)
    && typeof parsed.headSha === 'string' && gitTreeShaPattern.test(parsed.headSha)
    && (parsed.baseCommitSha === null
      || (typeof parsed.baseCommitSha === 'string' && gitTreeShaPattern.test(parsed.baseCommitSha)));
}

/**
 * Working tree limpo fora de `.harness/runtime/` (fail-closed em erro de Git).
 * @param {string} repositoryRoot
 * @returns {boolean}
 */
export function isWorktreeCleanOutsideRuntime(repositoryRoot) {
  const statusRes = runSafeGitCommand(
    ['--no-optional-locks', '-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'],
    { repositoryRoot },
  );
  if (!statusRes.ok) return false;
  return parseGitPorcelainZ(statusRes.output).entries.every(({ path }) => isHarnessRuntimePath(path));
}

function isCommittedCheckStampFresh(parsed, options, context) {
  if (!sha256HexPattern.test(parsed.stateDigest)) return false;
  const headTreeSha = resolveHeadTreeSha(options.repositoryRoot);
  if (!headTreeSha || parsed.treeSha !== headTreeSha) return false;
  if (!isWorktreeCleanOutsideRuntime(options.repositoryRoot)) return false;
  // Contexto já avaliado nesta chamada (contrato/arquitetura/selo lidos uma
  // vez em buildCheckContextState): sem reler selo nem contrato aqui.
  if (context.contractSemanticDigest !== parsed.contractSemanticDigest) return false;
  if (context.architectureDigest !== parsed.architectureDigest) return false;
  return (context.baseCommitSha ?? null) === (parsed.baseCommitSha ?? null);
}

function readCheckStampValue(options) {
  if (options.preReadStamp) return options.preReadStamp;
  const readRes = readSafeJson(options.stampPath, { repositoryRoot: options.repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
  return readRes.status === 'OK' ? readRes.value : null;
}

function readFreshCheckPassStamp(options) {
  const parsed = readCheckStampValue(options);
  if (!parsed) return null;
  if (!hasValidCheckStampShape(parsed)) return null;
  const maxDirtyBytes = normalizeMaxDirtyBytes(options.maxDirtyBytes);
  const context = buildCheckContextState({
    repositoryRoot: options.repositoryRoot,
    contractPath: options.contractPath,
    contractVerifiedPath: options.contractVerifiedPath,
    maxDirtyBytes,
    contextHints: options.contextHints ?? null,
  });
  if (!context) return null;
  if (parsed.headSha === context.headSha
    && parsed.contractSemanticDigest === context.contractSemanticDigest
    && parsed.architectureDigest === context.architectureDigest
    && parsed.baseCommitSha === context.baseCommitSha
    && canonicalStateDigest(context, parsed.treeSha) === parsed.stateDigest) {
    return parsed;
  }
  return isCommittedCheckStampFresh(parsed, options, context) ? parsed : null;
}

/**
 * Avaliação única do estado fresco: uma leitura do carimbo e um contexto
 * (contrato/arquitetura/selo/dirty) para frescor + scenarioTrace.
 * @param {any} options
 */
export function evaluateFreshCheckPassStamp(options) {
  const stamp = readFreshCheckPassStamp(options);
  if (!stamp) return { fresh: false, stamp: null, scenarioTrace: null };
  const trace = normalizeScenarioTrace(stamp.scenarioTrace);
  return { fresh: true, stamp, scenarioTrace: trace.length > 0 ? trace : null };
}

export function hasFreshCheckPassStamp(options) {
  return evaluateFreshCheckPassStamp(options).fresh;
}

/** Mapa AC -> folha aprovada do último check, só enquanto o fingerprint segue fresco. */
export function readFreshScenarioTrace(options) {
  return evaluateFreshCheckPassStamp(options).scenarioTrace;
}

function classifyStagedCode(result, path, code) {
  const staged = ![' ', '?'].includes(code[0]);
  if (isHarnessRuntimePath(path)) {
    if (staged) result.stagedRuntimePath ??= path;
    return;
  }
  if (/^(?:DD|AA|U.|.U)$/u.test(code)) result.unmergedPath ??= path;
  result.hasStaged ||= staged;
  result.hasUnstaged ||= code[1] !== ' ' || code[0] === '?';
}

function classifyStagedStatus(output) {
  const result = { hasStaged: false, hasUnstaged: false, unmergedPath: null, stagedRuntimePath: null };
  for (const { path, status, statuses } of parseGitPorcelainZ(output).entries) {
    // Entrada fundida pode carregar vários XY; classificar todos, não só o primeiro.
    for (const code of statuses?.length ? statuses : [status]) classifyStagedCode(result, path, code);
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
  const statusRes = runSafeGitCommand(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], { repositoryRoot });
  if (!statusRes.ok) return fail('STAGED_GIT_UNAVAILABLE', 'Não foi possível ler o index/working tree do Git.', 'Corrija o repositório Git e tente novamente.');
  const { hasStaged, hasUnstaged, unmergedPath, stagedRuntimePath } = classifyStagedStatus(statusRes.output);
  if (unmergedPath) return fail('STAGED_UNMERGED', `Index com conflito não resolvido: ${unmergedPath}`, `Resolva o conflito, faça stage e rode ${aegisCommand} check.`);
  if (stagedRuntimePath) return fail('STAGED_RUNTIME', `Arquivo de runtime staged não pode entrar no commit: ${stagedRuntimePath}`, `Remova .harness/runtime/ do index e rode ${aegisCommand} check.`);
  if (!hasStaged) return fail('STAGED_EMPTY', 'Nenhuma alteração staged para commitar.', `Faça git add das alterações e rode ${aegisCommand} check.`);
  if (hasUnstaged) {
    return fail('STAGED_DIRTY_WORKTREE', 'Há alterações unstaged/untracked fora do runtime; o estado testado pode diferir do commit.', `Faça stage de tudo que entra na entrega e rode ${aegisCommand} check novamente.`);
  }
  const fresh = readFreshCheckPassStamp({
    repositoryRoot, contractPath, contractVerifiedPath, stampPath, maxDirtyBytes,
  });
  if (!fresh) {
    return fail('STAGED_CHECK_STALE', `O index atual não corresponde a um ${aegisCommand} check aprovado.`, `Rode ${aegisCommand} check com o index já staged e tente commitar novamente.`);
  }
  const stagedTreeSha = computeStagedTreeSha({ repositoryRoot });
  if (!stagedTreeSha || stagedTreeSha !== fresh.treeSha) {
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
