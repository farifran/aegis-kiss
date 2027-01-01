import { compareCodeUnits } from './canonical_json.mjs';
import { resolveGitHeadSha } from './contract_verifier.mjs';
import { execFileSyncResolved } from './spawn_command.mjs';
import { buildSanitizedGitEnv, defaultGitTimeoutMs } from './subprocess_env.mjs';

const gitMaxBufferBytes = 10 * 1024 * 1024;

// Espelho local do padrão de sha do contract_verifier (privado lá); formato estável do git.
const reviewDeltaShaPattern = /^[0-9a-f]{7,64}$/iu;
const reviewDeltaMaxListedFiles = 50;

/**
 * Executa um subcomando `git` somente-leitura com ambiente sanitizado e timeout explícito.
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ trimOutput?: boolean, timeoutMs?: number }} [options]
 */
export function runGitCommand(args, cwd, { trimOutput = true, timeoutMs = defaultGitTimeoutMs } = {}) {
  try {
    const stdout = execFileSyncResolved('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: gitMaxBufferBytes,
      env: buildSanitizedGitEnv(null),
    });
    return { ok: true, output: trimOutput ? stdout.trimEnd() : stdout };
  } catch {
    return { ok: false, output: '' };
  }
}

export function isHarnessRuntimePath(relPath) {
  return relPath === '.harness/runtime' || String(relPath).startsWith('.harness/runtime/');
}

function mergeStatuses(prev, status) {
  const statuses = [...(prev?.statuses ?? [])];
  if (status && !statuses.includes(status)) statuses.push(status);
  return statuses;
}

function upsertGitEntry(entriesByPath, path, { deleted, status = null, previousPath = null }) {
  if (!path) return;
  const prev = entriesByPath.get(path);
  const statuses = mergeStatuses(prev, status);
  entriesByPath.set(path, {
    path,
    deleted: prev ? (prev.deleted && deleted) : deleted,
    status: prev?.status ?? status,
    statuses,
    previousPath: prev?.previousPath ?? previousPath,
  });
}

export function parseGitPorcelainZ(output) {
  const tokens = output.split('\0');
  const entriesByPath = new Map();
  const untrackedFiles = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    // Porcelain -z: rename/copy é `XY <destino>\0<origem>\0` (ordem invertida, sem `->`).
    const isRenameOrCopy = status.includes('R') || status.includes('C');
    upsertGitEntry(entriesByPath, firstPath, {
      deleted: status.includes('D'),
      status,
      previousPath: isRenameOrCopy ? (tokens[i + 1] ?? null) : null,
    });
    if (status === '??' && firstPath) untrackedFiles.add(firstPath);
    if (isRenameOrCopy) {
      upsertGitEntry(entriesByPath, tokens[i + 1], { deleted: status.includes('R'), status });
      i += 1;
    }
  }
  return { entries: [...entriesByPath.values()], untrackedFiles };
}

export function parseGitNameStatusZ(output) {
  const tokens = output.split('\0');
  const entriesByPath = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i]?.[0];
    if (!code) continue;
    if (code === 'R' || code === 'C') {
      upsertGitEntry(entriesByPath, tokens[i + 1], { deleted: code === 'R', status: code });
      upsertGitEntry(entriesByPath, tokens[i + 2], { deleted: false, status: code, previousPath: tokens[i + 1] ?? null });
      i += 2;
    } else {
      upsertGitEntry(entriesByPath, tokens[i + 1], { deleted: code === 'D', status: code });
      i += 1;
    }
  }
  return [...entriesByPath.values()];
}

export function runGitStatusPorcelain(repositoryRoot) {
  return runGitCommand(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z', '-uall'], repositoryRoot, { trimOutput: false });
}

function sanitizeReviewDeltaPath(relPath) {
  let sanitized = '';
  for (const ch of String(relPath)) {
    const code = ch.codePointAt(0) ?? 0;
    sanitized += code < 0x20 || code === 0x7f ? '?' : ch;
  }
  return sanitized;
}

function emptyReviewDeltaTotals() {
  return { files: 0, trackedFiles: 0, untrackedFiles: 0, insertions: 0, deletions: 0, binaryFiles: 0 };
}

function degradedReviewDeltaPacket(reason, baseCommitSha, headCommitSha) {
  return {
    available: false,
    reason,
    baseCommitSha,
    headCommitSha,
    baseIsAncestor: null,
    changedFiles: [],
    untrackedFiles: [],
    totals: emptyReviewDeltaTotals(),
    truncated: false,
  };
}

function parseReviewDeltaCountPair(fields) {
  const insertions = fields[0] === '-' ? null : Number(fields[0]);
  const deletions = fields[1] === '-' ? null : Number(fields[1]);
  if ((insertions !== null && !Number.isInteger(insertions))
    || (deletions !== null && !Number.isInteger(deletions))
    || (insertions === null) !== (deletions === null)) return null;
  return { insertions, deletions };
}

function parseReviewDeltaNumstatZ(output) {
  const countsByPath = new Map();
  const tokens = String(output ?? '').split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (!record) continue;
    const fields = record.split('\t');
    if (fields.length < 3) return null;
    const counts = parseReviewDeltaCountPair(fields);
    if (!counts) return null;
    let path = fields.slice(2).join('\t');
    if (!path) {
      const renamedPath = tokens[i + 2];
      if (!tokens[i + 1] || !renamedPath) return null;
      path = renamedPath;
      i += 2;
    }
    countsByPath.set(path, counts);
  }
  return countsByPath;
}

function fetchReviewDeltaGitOutputs(repositoryRoot, base, timeoutMs) {
  const stepOpts = { trimOutput: false, timeoutMs };
  const nameStatusRes = runGitCommand(['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', base], repositoryRoot, stepOpts);
  const numstatRes = runGitCommand(['-c', 'core.quotepath=false', 'diff', '--numstat', '-z', base], repositoryRoot, stepOpts);
  const untrackedRes = runGitCommand(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], repositoryRoot, stepOpts);
  if (!nameStatusRes.ok || !numstatRes.ok || !untrackedRes.ok) return null;
  return { nameStatusOutput: nameStatusRes.output, numstatOutput: numstatRes.output, untrackedOutput: untrackedRes.output };
}

function buildReviewDeltaChangedFiles(entries, countsByPath, totals, excludedSet = new Set()) {
  const renameSources = new Set(entries.map((entry) => entry.previousPath).filter(Boolean));
  const changed = [];
  for (const entry of entries) {
    if (renameSources.has(entry.path) || isHarnessRuntimePath(entry.path)) continue;
    // Excluído pela demanda não entra no packet (nem como origem de rename).
    if (excludedSet.has(entry.path) || (entry.previousPath && excludedSet.has(entry.previousPath))) continue;
    const counts = countsByPath.get(entry.path);
    if (!counts) return null;
    if (counts.insertions === null) totals.binaryFiles += 1;
    else { totals.insertions += counts.insertions; totals.deletions += counts.deletions; }
    changed.push({
      path: sanitizeReviewDeltaPath(entry.path),
      status: entry.status ?? '?',
      previousPath: entry.previousPath ? sanitizeReviewDeltaPath(entry.previousPath) : null,
      insertions: counts.insertions,
      deletions: counts.deletions,
    });
  }
  return changed;
}

function resolveReviewDeltaAncestry(repositoryRoot, base, headCommitSha, timeoutMs) {
  if (headCommitSha === base) return true;
  if (!headCommitSha) return false;
  return runGitCommand(['merge-base', '--is-ancestor', base, 'HEAD'], repositoryRoot, { timeoutMs }).ok;
}

function resolveReviewDeltaBase(repositoryRoot, baseCommitSha, timeoutMs) {
  const rawBase = typeof baseCommitSha === 'string' ? baseCommitSha.trim() : baseCommitSha;
  if (!rawBase) {
    return { degraded: degradedReviewDeltaPacket('base_missing', null, resolveGitHeadSha(repositoryRoot, { timeoutMs })) };
  }
  if (typeof rawBase !== 'string' || !reviewDeltaShaPattern.test(rawBase)) {
    return { degraded: degradedReviewDeltaPacket('base_invalid', null, resolveGitHeadSha(repositoryRoot, { timeoutMs })) };
  }
  return { base: rawBase, headCommitSha: resolveGitHeadSha(repositoryRoot, { timeoutMs }) };
}

/**
 * Packet de delta somente-leitura para o reviewer S4.1/S4.2: base, HEAD, arquivos
 * alterados vs base (status + contagens), não rastreados e totais. Nunca lança:
 * degrada para `available: false` com `reason` explícito (discovery, não portão).
 * @param {{ repositoryRoot: string, baseCommitSha?: string | null, timeoutMs?: number, excludedPaths?: string[] }} options
 */
export function collectReviewDeltaPacket({ repositoryRoot, baseCommitSha = null, timeoutMs = defaultGitTimeoutMs, excludedPaths = [] }) {
  const excludedSet = new Set(Array.isArray(excludedPaths) ? excludedPaths : []);
  const resolvedBase = resolveReviewDeltaBase(repositoryRoot, baseCommitSha, timeoutMs);
  if (resolvedBase.degraded) return resolvedBase.degraded;
  const { base, headCommitSha } = resolvedBase;
  try {
    const outputs = fetchReviewDeltaGitOutputs(repositoryRoot, base, timeoutMs);
    if (!outputs) return degradedReviewDeltaPacket('git_unavailable', base, headCommitSha);
    const countsByPath = parseReviewDeltaNumstatZ(outputs.numstatOutput);
    if (!countsByPath) return degradedReviewDeltaPacket('git_unavailable', base, headCommitSha);
    const totals = emptyReviewDeltaTotals();
    const changed = buildReviewDeltaChangedFiles(parseGitNameStatusZ(outputs.nameStatusOutput), countsByPath, totals, excludedSet);
    if (!changed) return degradedReviewDeltaPacket('git_unavailable', base, headCommitSha);
    const untrackedAll = outputs.untrackedOutput.split('\0').filter(Boolean)
      .filter((relPath) => !isHarnessRuntimePath(relPath) && !excludedSet.has(relPath));
    totals.trackedFiles = changed.length;
    totals.untrackedFiles = untrackedAll.length;
    totals.files = changed.length + untrackedAll.length;
    changed.sort((a, b) => compareCodeUnits(a.path, b.path));
    const untrackedFiles = untrackedAll.map(sanitizeReviewDeltaPath).sort(compareCodeUnits);
    const baseIsAncestor = resolveReviewDeltaAncestry(repositoryRoot, base, headCommitSha, timeoutMs);
    return {
      available: true,
      reason: null,
      baseCommitSha: base,
      headCommitSha,
      baseIsAncestor,
      changedFiles: changed.slice(0, reviewDeltaMaxListedFiles),
      untrackedFiles: untrackedFiles.slice(0, reviewDeltaMaxListedFiles),
      totals,
      truncated: changed.length > reviewDeltaMaxListedFiles || untrackedFiles.length > reviewDeltaMaxListedFiles,
    };
  } catch {
    return degradedReviewDeltaPacket('git_unavailable', base, headCommitSha);
  }
}
