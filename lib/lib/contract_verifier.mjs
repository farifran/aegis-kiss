import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { computeArchitectureDigest, findContractArchitectureViolations, loadArchitectureRulesOrNull, updateFenceState } from './architecture_rules.mjs';
import { executableCodeExtensionPattern } from './ast_adapters.mjs';
import { compareCodeUnits, escapeRegex, sha256 } from './canonical_json.mjs';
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
import { aegisCommand } from './command_name.mjs';

const forbiddenPathPattern = /(?:\/etc\/|\/proc\/|\/sys\/|~\/|\.\.\/)/u;
const outOfScopeLinePattern = /^\s*[-*]?\s*(?:\*\*)?(?:fora do escopo|out of scope)\b/iu;
const readOnlyLinePattern = /\b(?:inalterad[oa]|read-only|somente leitura)\b/iu;
const pendingMarkerCaseInsensitivePattern = /(?:\[\s*pendente\b|\bpending_q\d+\b|\btbd\b|\bfixme\b|\ba\s+definir\b|\btodo\s*:)/iu;
const pendingTodoCaseSensitivePattern = /\bTODO\b/u;
const newFileHintPattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\)|novo arquivo|new file)/iu;
const adjacentNewTagAfterPattern = /^[\s`'")\],:-]*(?:\[novo\]|\(novo\)|\[new\]|\(new\))/iu;
const adjacentNewTagBeforePattern = /(?:\[novo\]|\(novo\)|\[new\]|\(new\))[\s`'"([,:-]*$/iu;
const separateTestDirPattern = /(?:^|\/)(?:tests?|__tests__)\//iu;
const ignoredScanDirs = new Set([
  'node_modules', '.git', '.github', '.harness', '.opencode', '.agents', 'dist', 'build', 'coverage', '.next', '.vite', '.turbo',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
]);
const targetHeadingPattern = /(?:arquivos|caminhos|files|paths|superf[ií]cie)/iu;
const decisionsHeadingPattern = /(?:decisões|decisoes|decisions)/iu;
const casesHeadingPattern = /(?:casos|provas?|cen[aá]rios|aceita[cç][aã]o|tests?|acceptance)/iu;
const gitShaPattern = /^[0-9a-f]{7,64}$/iu;
const symbolBeforeRefPattern = /`([A-Za-z_$][A-Za-z0-9_$]{2,})(?:[^`]*)`\s*\(\s*`?$/u;
const knownFileExtensionPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|yml|yaml|toml|sh|bash|py|pyi|go|rs|sql|env|lock|txt|cfg|ini|css|html|xml)$/iu;
const knownRootFilenamePattern = /^(?:Dockerfile|Makefile|Procfile|aegis|LICENSE|README|CHANGELOG)$/u;
const contractStampSchema = 'aegis.contract_verified.v1';

function hasPendingMarker(line) {
  return pendingMarkerCaseInsensitivePattern.test(line) || pendingTodoCaseSensitivePattern.test(line);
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

function buildRootPrefixAlternation(roots) {
  return [...new Set(roots.filter(Boolean))].map(escapeRegex).join('|');
}

// Com raiz '.' (repositório inteiro) não há prefixo: caminho válido tem '/' ou extensão.
function buildAuthorizedPathPattern(roots) {
  if (roots.includes('.')) {
    return /(?<![A-Za-z0-9_./-])((?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)+)/gu;
  }
  const rootAlt = buildRootPrefixAlternation(roots);
  if (!rootAlt) return null;
  return new RegExp(`(?<![A-Za-z0-9_./-])((?:${rootAlt})\\/[A-Za-z0-9_./-]+)`, 'gu');
}

export function computeContractDigest(contractText) {
  const lines = [];
  let activeFence = null;
  for (const rawLine of String(contractText ?? '').replace(/\r\n?/gu, '\n').split('\n')) {
    const line = rawLine.trimEnd();
    const fence = updateFenceState(line, activeFence);
    const insideFence = activeFence !== null || fence.activeFence !== null;
    activeFence = fence.activeFence;
    if (line.length === 0 && !insideFence) continue;
    lines.push(line);
  }
  return sha256(lines.join('\n'));
}

/**
 * @param {{
 *   stampPath: string,
 *   contractText: string,
 *   sourceRoots: Iterable<string>,
 *   authorizedPaths: Iterable<string>,
 *   baseCommitSha?: string | null,
 *   repositoryRoot?: string | null | undefined,
 *   risk?: 'normal' | 'high' | null,
 * }} options
 */
export async function writeContractVerificationStamp({
  stampPath,
  contractText,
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
      markdown: contractText,
      authorizedPaths: normalizedPaths,
      repositoryRoot: repositoryRoot ?? null,
    }).risk;
  const payload = `${JSON.stringify({
    schema: contractStampSchema,
    contractDigest: computeContractDigest(contractText),
    sourceRoots: [...sourceRoots],
    authorizedPaths: normalizedPaths,
    scenarioIds: extractScenarioIds(contractText),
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

function isValidContractStamp(parsed) {
  if (parsed?.schema !== contractStampSchema || typeof parsed.contractDigest !== 'string') return false;
  const ids = parsed.scenarioIds;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) return false;
  if (![undefined, 'normal', 'high'].includes(parsed.risk)) return false;
  const arch = parsed.architectureDigest;
  return arch === undefined || arch === null || /^[0-9a-f]{64}$/iu.test(arch);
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

const reviewStampSchema = 'aegis.contract_review_stamp.v1';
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
 * Sequência canônica de selo do contrato (fonte única dos textos de hint):
 * dry-run -> auditoria S4.1 -> record-review PASS -> selo humano no terminal.
 * @param {{ reseal?: boolean, markdown?: boolean }} [options]
 */
export function buildContractSealFlow({ reseal = false, markdown = false } = {}) {
  const wrap = (cmd) => (markdown ? `\`${cmd}\`` : cmd);
  const dryRunCommand = wrap(`${aegisCommand} verify-contract --dry-run`);
  const recordCommand = wrap(`${aegisCommand} record-review PASS`);
  const sealCommand = wrap(`${aegisCommand} verify-contract`);
  return `faça revisão proporcional (normal: auto-revisão; alto/ambíguo: reviewer independente), rode ${dryRunCommand} && ${recordCommand} e peça ao humano para ${reseal ? 're-selar' : 'selar'} no terminal com ${sealCommand}`;
}

/**
 * @param {{
 *   stampPath: string,
 *   contractText: string,
 *   verdict: string,
 *   reviewerId?: string | null,
 *   reviewDigest?: string | null,
 *   repositoryRoot?: string | null | undefined,
 * }} options
 */
export async function writeReviewStamp({
  stampPath,
  contractText,
  verdict,
  reviewerId = null,
  reviewDigest = null,
  repositoryRoot = undefined,
}) {
  if (!reviewStampVerdicts.has(verdict)) throw new Error('invalid_review_verdict');
  if (reviewDigest !== null && !reviewDigestPattern.test(reviewDigest)) throw new Error('invalid_review_digest');
  const payload = `${JSON.stringify({
    schema: reviewStampSchema,
    verdict,
    contractDigest: computeContractDigest(contractText),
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
  if (parsed?.schema !== reviewStampSchema
    || !reviewStampVerdicts.has(parsed.verdict)
    || typeof parsed.contractDigest !== 'string'
    || (parsed.reviewerId !== undefined && typeof parsed.reviewerId !== 'string')
    || (parsed.reviewDigest !== undefined && !reviewDigestPattern.test(parsed.reviewDigest))) {
    return null;
  }
  return parsed;
}

/**
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   stampPath?: string | null,
 * }} options
 */
export function validateReviewStamp({ repositoryRoot, contractPath, stampPath = null }) {
  const fail = (reason) => ({ ok: false, reason, stamp: null });
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return fail(`Sem contract.md ativo; crie .harness/runtime/contract.md e valide o contrato: ${buildContractSealFlow()}.`);
  }
  if (contractRead.status !== 'OK') return fail('contract.md inválido, symlink ou fora do repositório.');

  const { risk } = evaluateEffectiveContractRisk({
    markdown: contractRead.text ?? '',
    repositoryRoot,
  });
  const stamp = readReviewStamp(
    stampPath ?? resolve(dirname(contractPath), 'contract-review.json'),
    { repositoryRoot },
  );
  if (!stamp) {
    const skipHint = risk === 'high'
      ? '.'
      : ` — ou o humano assume o pulo da revisão com ${aegisCommand} record-review SKIP no terminal.`;
    return fail(`Auditoria S4.1 ainda não registrada para este contrato (carimbo ausente ou inválido); ${buildContractSealFlow()}${skipHint}`);
  }
  const reviewerError = independentReviewError({ repositoryRoot, risk, verdict: stamp.verdict, reviewerId: stamp.reviewerId ?? null, reviewDigest: stamp.reviewDigest ?? null });
  if (reviewerError) return fail(reviewerError);
  if (stamp.contractDigest !== computeContractDigest(contractRead.text)) {
    return fail(`Carimbo de revisão defasado: contract.md mudou após a auditoria S4.1; reaudite o delta e valide o contrato: ${buildContractSealFlow()}.`);
  }

  return { ok: true, reason: null, stamp };
}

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

function resolveValidatedStampRisk(stamp, contractText, repositoryRoot) {
  const effectiveRisk = evaluateEffectiveContractRisk({
    markdown: contractText ?? '',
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
  const fail = (reason) => ({ ok: false, reason, stamp: null, contractText: null, baseCommitSha: null, risk: /** @type {string} */ ('normal') });
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return fail(`Sem contract.md ativo; crie .harness/runtime/contract.md e valide via ${aegisCommand} verify-contract.`);
  }
  if (contractRead.status !== 'OK') return fail('contract.md inválido, symlink ou fora do repositório.');

  const stamp = readContractVerificationStamp(
    stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'),
    { repositoryRoot },
  );
  if (!stamp) {
    return fail(`contract.md ainda não foi validado (selo ausente ou inválido); rode ${aegisCommand} verify-contract antes de editar ou checar arquivos de produto.`);
  }
  if (stamp.contractDigest !== computeContractDigest(contractRead.text)) {
    return fail(`contract.md foi alterado após validação; rode ${aegisCommand} verify-contract novamente.`);
  }
  const contextError = stampContextError(stamp, repositoryRoot, sourceRoots);
  if (contextError) return fail(contextError);

  const ancestry = validateBaseCommitAncestry(repositoryRoot, stamp.baseCommitSha, timeoutMs);
  if (!ancestry.ok) return fail(ancestry.reason);

  return {
    ok: true,
    reason: null,
    stamp,
    contractText: contractRead.text,
    baseCommitSha: ancestry.baseCommitSha,
    risk: resolveValidatedStampRisk(stamp, contractRead.text, repositoryRoot),
  };
}

export function validateContractContinuity({ repositoryRoot, contractPath, stampPath = null, baseCommitSha = null }) {
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  const stamp = readContractVerificationStamp(
    stampPath ?? resolve(dirname(contractPath), 'contract-verified.json'),
    { repositoryRoot },
  );
  if (contractRead.status !== 'OK' || !Array.isArray(stamp?.scenarioIds)) return [];
  if (stamp.baseCommitSha && baseCommitSha && stamp.baseCommitSha !== baseCommitSha) return [];
  const contractText = contractRead.text ?? '';
  const currentIds = new Set(extractScenarioIds(contractText));
  const retiredIds = new Set([...contractText.matchAll(/\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/giu)].map((m) => (m[1] ?? '').toUpperCase()));
  const removed = stamp.scenarioIds.filter((id) => !currentIds.has(id) && !retiredIds.has(id));
  return removed.length === 0 ? [] : [
    `Continuidade do contrato: ${removed.join(', ')} removido(s) do contrato selado sem aposentadoria explícita; restaure o cenário ou declare em Decisões: "- Aposenta ${removed[0]}: <motivo>".`,
  ];
}

// Aceita rótulos em texto puro, negrito ou código, exigindo texto não vazio após o rótulo.
function scenarioLabelPattern(labels, allowQue = false) {
  const core = `(?:${labels})`;
  const variants = [`\\*\\*${core}:\\*\\*`, `\\*\\*${core}\\*\\*:`, `\`${core}:\``, `\`${core}\`:`, `${core}:`];
  if (allowQue) variants.push(`\\*\\*${core}\\s+que\\*\\*`, `${core}\\s+que\\b`);
  return new RegExp(`^[ \\t]*(?:[-*]|\\d+\\.)?[ \\t]*(?:${variants.join('|')})[ \\t]*\\S`, 'iu');
}

const givenLabelPattern = scenarioLabelPattern('Dado|Given', true);
const whenLabelPattern = scenarioLabelPattern('Quando|When');
const thenLabelPattern = scenarioLabelPattern('Ent[aã]o|Then');

function splitMarkdownSections(markdown) {
  const sections = [];
  let current = { level: 0, heading: '', lines: /** @type {string[]} */ ([]) };
  let fence = null;
  for (const line of String(markdown ?? '').split('\n')) {
    const fenceState = updateFenceState(line, fence);
    fence = fenceState.activeFence;
    if (fenceState.matched) {
      current.lines.push(line);
      continue;
    }
    const hm = !fence ? line.match(/^(#{1,6})\s+(.+)$/u) : null;
    if (hm && hm[1] && hm[2]) {
      sections.push(current);
      current = { level: hm[1].length, heading: hm[2].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return sections;
}

function collectTierSectionLines(sections, predicate, headingPattern, includeSubheadings) {
  const collected = [];
  let matched = false;
  for (let i = 0; i < sections.length; i += 1) {
    const s = sections[i];
    if (!s.heading || !predicate(s) || !headingPattern.test(s.heading)) continue;
    matched = true;
    collected.push(...s.lines);
    while (i + 1 < sections.length && sections[i + 1].level > s.level) {
      i += 1;
      if (includeSubheadings && sections[i].heading) collected.push(sections[i].heading);
      collected.push(...sections[i].lines);
    }
  }
  return matched ? collected : null;
}

function collectSectionLines(sections, headingPattern, { includeSubheadings = false } = {}) {
  const singleDocTitle = sections.filter((s) => s.level === 1).length === 1 && sections.some((s) => s.level === 2);
  const tiers = [
    (s) => s.level > 0 && s.level <= 2 && !(singleDocTitle && s.level === 1),
    (s) => s.level === 1,
    (s) => s.level >= 3,
  ];
  for (const predicate of tiers) {
    const found = collectTierSectionLines(sections, predicate, headingPattern, includeSubheadings);
    if (found) return found;
  }
  return null;
}

function extractTargetSection(sections) {
  return collectSectionLines(sections, targetHeadingPattern);
}

function getCasesSectionLines(markdown) {
  return collectSectionLines(splitMarkdownSections(markdown), casesHeadingPattern, { includeSubheadings: true })
    ?? String(markdown ?? '').split('\n');
}

export function countContractScenarios(markdown) {
  const lines = getCasesSectionLines(markdown);
  return Math.min(
    lines.filter((l) => givenLabelPattern.test(l)).length,
    lines.filter((l) => whenLabelPattern.test(l)).length,
    lines.filter((l) => thenLabelPattern.test(l)).length,
  );
}

export function extractScenarioIds(markdown) {
  const ids = new Set();
  for (const line of getCasesSectionLines(markdown)) {
    if (outOfScopeLinePattern.test(line)) continue;
    for (const m of line.matchAll(/\b(AC-\d+(?:-\d+)?)\b/gu)) ids.add(m[1]);
  }
  return [...ids];
}

/** Perfil de risco do contrato: ausência = normal (compatível); alto tem consequência mecânica no gate de revisão. */
export function extractContractRisk(markdown) {
  const lines = collectSectionLines(splitMarkdownSections(markdown), decisionsHeadingPattern) ?? [];
  const declared = lines.flatMap((line) => {
    const match = line.match(/^\s*[-*]?\s*(?:risco|risk)\s*:\s*(\S+)\s*$/iu);
    return match ? [match[1].toLowerCase()] : [];
  });
  if (declared.length === 0) return { risk: 'normal', error: null };
  if (declared.length > 1) return { risk: 'normal', error: 'Declare Risco uma única vez em Decisões: normal ou alto.' };
  if (declared[0] === 'normal') return { risk: 'normal', error: null };
  if (declared[0] === 'alto' || declared[0] === 'high') return { risk: 'high', error: null };
  return { risk: 'normal', error: `Risco inválido "${declared[0]}": use normal ou alto em Decisões.` };
}

const manifestOrLockfilePattern = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/iu;
const governancePathPattern = /(?:^|\/)ARCHITECTURE\.md$|^\.harness\/config(?:\/|$)/iu;
const acRetirementDirectivePattern = /\bAposenta(?:r)?\s+(AC-\d+(?:-\d+)?)\s*[:—-]\s*\S/iu;
const testPathForRiskPattern = /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(?:py|go))$/iu;
const testRemovalVerbPattern = /\b(?:remover|remocao|remo[cç][aã]o|deletar|excluir|apagar|remove|delete|drop)\b/iu;

function normalizeRiskPathToken(raw) {
  const cleaned = cleanPathToken(String(raw ?? '')).replace(/^\.\//u, '');
  return cleaned.replaceAll('\\', '/');
}

function collectActiveTargetLinesAndTokens(markdown, repositoryRoot) {
  const targetLines = extractTargetSection(splitMarkdownSections(markdown)) ?? [];
  const activeLines = targetLines.filter((line) => !outOfScopeLinePattern.test(line) && !readOnlyLinePattern.test(line));
  const tokens = new Set();
  for (const line of activeLines) {
    for (const candidate of extractTargetSectionCandidates(line, repositoryRoot)) {
      const normalized = normalizeRiskPathToken(candidate);
      if (normalized) tokens.add(normalized);
    }
    for (const match of line.matchAll(/`([^`\n]+)`/gu)) {
      const normalized = normalizeRiskPathToken(match[1]);
      if (normalized && !normalized.includes(' ')) tokens.add(normalized);
    }
  }
  return { activeLines, tokens: [...tokens].sort(compareCodeUnits) };
}

function hasTestRetirementOrRemoval(markdown, activeLines, repositoryRoot) {
  if (acRetirementDirectivePattern.test(String(markdown ?? ''))) return true;
  for (const line of activeLines) {
    if (!testRemovalVerbPattern.test(line)) continue;
    const candidates = extractTargetSectionCandidates(line, repositoryRoot);
    if (candidates.some((c) => testPathForRiskPattern.test(normalizeRiskPathToken(c)) || isProductTestPath(c))) {
      return true;
    }
  }
  return false;
}

function resolvePathsForRiskEvaluation(markdown, authorizedPaths, repositoryRoot, projectConfig) {
  if (authorizedPaths !== undefined) {
    return [...new Set([...authorizedPaths].map((p) => normalizeRiskPathToken(p)).filter(Boolean))].sort(compareCodeUnits);
  }
  if (repositoryRoot) {
    const effectiveRoots = resolveSourceRoots(repositoryRoot);
    return extractAuthorizedPaths(markdown, effectiveRoots, repositoryRoot, projectConfig?.protectedPaths ?? []).authorizedPaths;
  }
  return extractAuthorizedPaths(markdown).authorizedPaths;
}

function collectInferredRiskSignals({ markdown, paths, effectiveSensitivePaths, repositoryRoot, maxNormalAuthorizedFiles }) {
  /** @type {Array<{ code: string, reason: string }>} */
  const signals = [];
  const { activeLines, tokens } = collectActiveTargetLinesAndTokens(markdown, repositoryRoot);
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
  if (hasTestRetirementOrRemoval(markdown, activeLines, repositoryRoot)) {
    signals.push({ code: 'TEST_RETIREMENT_OR_REMOVAL', reason: 'Aposentadoria de cenário AC-* ou remoção de teste detectada no contrato.' });
  }
  const fanoutLimit = Number.isInteger(maxNormalAuthorizedFiles) && maxNormalAuthorizedFiles > 0 ? maxNormalAuthorizedFiles : 10;
  if (paths.length > fanoutLimit) {
    signals.push({ code: 'HIGH_FANOUT_SCOPE', reason: `Escopo de alto fan-out: ${paths.length} arquivos autorizados (limite normal: ${fanoutLimit}).` });
  }
  return signals.sort((a, b) => compareCodeUnits(a.code, b.code) || compareCodeUnits(a.reason, b.reason));
}

/**
 * Calcula o risco efetivo do contrato (`max(declarado, inferido)`) a partir de sinais
 * determinísticos objetivos, mantendo `extractContractRisk` como parser retrocompatível.
 * @param {{
 *   markdown: string,
 *   authorizedPaths?: Iterable<string>,
 *   repositoryRoot?: string | null,
 *   sensitivePaths?: string[] | null,
 *   maxNormalAuthorizedFiles?: number,
 * }} options
 */
export function evaluateEffectiveContractRisk(options) {
  const { markdown, authorizedPaths, repositoryRoot = null, sensitivePaths = null, maxNormalAuthorizedFiles = 10 } = options;
  const declared = extractContractRisk(markdown);
  const projectConfig = repositoryRoot ? loadProjectConfig(repositoryRoot) : null;
  const effectiveSensitivePaths = Array.isArray(sensitivePaths)
    ? sensitivePaths
    : (projectConfig?.sensitivePaths ?? []);
  const paths = resolvePathsForRiskEvaluation(markdown, authorizedPaths, repositoryRoot, projectConfig);
  const signals = collectInferredRiskSignals({
    markdown,
    paths,
    effectiveSensitivePaths,
    repositoryRoot,
    maxNormalAuthorizedFiles,
  });
  const inferredRisk = signals.length > 0 ? 'high' : 'normal';
  const risk = declared.risk === 'high' || inferredRisk === 'high' ? 'high' : 'normal';
  return {
    risk,
    declaredRisk: declared.risk,
    inferredRisk,
    elevated: declared.risk !== 'high' && risk === 'high',
    signals,
    error: declared.error,
  };
}

function cleanPathToken(raw) {
  return raw
    .trim()
    .replace(/^['"`(]+/u, '')
    .replace(/[.,;:!?)'"`]+$/u, '')
    .replace(/:L?\d+(?:-L?\d+)?$/u, '');
}

const knownDirPrefixPattern = /^(?:\.{1,2}\/|\/|(?:src|app|lib|test|tests|scripts|docs|packages|config|governance|bin|cmd|pkg|internal|\.github|\.harness)\/)/iu;

function isInvalidPathToken(token) {
  return !token || token === '/' || token.includes(' ') || /^https?:\/\//iu.test(token);
}

function matchesKnownPathSyntax(token) {
  return /^\.[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u.test(token)
    || knownFileExtensionPattern.test(token)
    || knownRootFilenamePattern.test(token);
}

function hasSlashPathHint(token, quoted) {
  if (!token.includes('/')) return false;
  return quoted || token.endsWith('/') || knownDirPrefixPattern.test(token);
}

function looksLikePathCandidate(token, repositoryRoot, { quoted = false } = {}) {
  if (isInvalidPathToken(token)) return false;
  if (/^\.{2,}$/u.test(token)) return token === '..';
  if (matchesKnownPathSyntax(token) || hasSlashPathHint(token, quoted)) return true;
  return Boolean(repositoryRoot && existsSync(resolve(repositoryRoot, token)));
}

function extractTargetSectionCandidates(line, repositoryRoot) {
  const candidates = [];
  const seen = new Set();
  const add = (raw, quoted) => {
    const cleaned = cleanPathToken(raw);
    if (!cleaned || seen.has(cleaned)) return;
    if (looksLikePathCandidate(cleaned, repositoryRoot, { quoted })) {
      seen.add(cleaned);
      candidates.push(cleaned);
    }
  };

  for (const match of line.matchAll(/`([^`\n]+)`/gu)) {
    add(match[1], true);
  }
  const withoutTicks = line.replace(/`[^`\n]+`/gu, ' ');
  for (const token of withoutTicks.split(/\s+/u)) {
    add(token, false);
  }
  return candidates;
}

function resolveAuthorizedCandidate(rawMatch, repositoryRoot, sourceRoots, effectiveProtected) {
  const cleaned = rawMatch.replace(/[.,;:!?)]+$/u, '');
  if (!cleaned || cleaned.endsWith('/')) return null;
  const resolvedPath = repositoryRoot
    ? normalizeRepoRelativePath(repositoryRoot, cleaned)
    : cleaned.replace(/^\.\//u, '');
  if (!resolvedPath || !isEditableProductPath(resolvedPath, sourceRoots, effectiveProtected)) return null;
  if (sourceRoots.includes(resolvedPath)) return null;
  return resolvedPath;
}

function collectAuthorizedPathsFromLine(line, ctx) {
  if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) return;
  const isNewLine = newFileHintPattern.test(line);
  for (const match of line.matchAll(ctx.authPathPattern)) {
    const resolvedPath = resolveAuthorizedCandidate(match[1], ctx.repositoryRoot, ctx.sourceRoots, ctx.effectiveProtected);
    if (!resolvedPath) continue;
    ctx.authorized.add(resolvedPath);
    if (isNewLine) ctx.newPaths.add(resolvedPath);
  }
}

/**
 * Extrai os caminhos autorizados declarados na seção de arquivos do contract.md,
 * usando estritamente as mesmas raízes de produto de guard-path e check.
 * @param {string} markdown
 * @param {string[]} [sourceRoots]
 * @param {string | null} [repositoryRoot]
 * @param {string[] | null} [protectedPaths]
 */
export function extractAuthorizedPaths(markdown, sourceRoots = ['src', 'app', 'lib'], repositoryRoot = null, protectedPaths = null) {
  const sections = splitMarkdownSections(markdown);
  const targetLines = extractTargetSection(sections);
  const authorized = new Set();
  const newPaths = new Set();
  const effectiveProtected = protectedPaths ?? (repositoryRoot ? loadProjectConfig(repositoryRoot).protectedPaths : []);

  const authPathPattern = buildAuthorizedPathPattern(sourceRoots);
  if (!authPathPattern) return { authorizedPaths: [], newPaths: [] };
  const ctx = { authPathPattern, repositoryRoot, sourceRoots, effectiveProtected, authorized, newPaths };

  const linesToScan = targetLines !== null ? targetLines : markdown.split('\n');
  for (const line of linesToScan) {
    collectAuthorizedPathsFromLine(line, ctx);
  }

  return {
    authorizedPaths: [...authorized].sort(),
    newPaths: [...newPaths].sort(),
  };
}

function assertInsideRepo(repositoryRoot, relPath) {
  const checked = resolveSafePathInRoot(relPath, repositoryRoot);
  return checked.ok ? checked.canonicalPath : null;
}

/**
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number | undefined }} [options]
 */
export function readSafeContractText(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const readRes = readSafeUtf8Text(contractPath, { repositoryRoot, maxBytes });
  if (readRes.status === 'MISSING') {
    return { status: 'MISSING', text: null };
  }
  if (readRes.status !== 'OK' || readRes.text === null) {
    return { status: 'SYMLINK_OR_INVALID', text: null };
  }
  return { status: 'OK', text: readRes.text.replace(/\r\n?/gu, '\n') };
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

function isMatchTaggedAsNew(line, matches, index, lineHasNew) {
  const m = matches[index];
  const after = line.slice(m.index + m[0].length, matches[index + 1]?.index ?? line.length);
  const before = line.slice(index > 0 ? matches[index - 1].index + matches[index - 1][0].length : 0, m.index);
  return (matches.length === 1 && lineHasNew)
    || adjacentNewTagAfterPattern.test(after)
    || adjacentNewTagBeforePattern.test(before);
}

function findExistingNewFilePath(repositoryRoot, rawMatch, warned) {
  const refPath = rawMatch.replace(/[.,;:!?)]+$/u, '');
  if (!refPath || refPath.endsWith('/')) return null;
  const norm = normalizeRepoRelativePath(repositoryRoot, refPath);
  if (!norm || warned.has(norm)) return null;
  const abs = assertInsideRepo(repositoryRoot, norm);
  return abs && existsSync(abs) ? norm : null;
}

function collectExistingNewFileWarnings(repositoryRoot, targetLines, sourceRoots) {
  const out = [];
  const pathRe = buildAuthorizedPathPattern(sourceRoots);
  if (!targetLines || !pathRe) return out;

  const warned = new Set();
  for (const line of targetLines) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
    const matches = [...line.matchAll(pathRe)];
    const lineHasNew = newFileHintPattern.test(line);
    matches.forEach((m, i) => {
      if (!isMatchTaggedAsNew(line, matches, i, lineHasNew)) return;
      const existingPath = findExistingNewFilePath(repositoryRoot, m[1], warned);
      if (existingPath) {
        warned.add(existingPath);
        out.push(`Arquivo marcado como [novo] em ## Arquivos já existe no disco: \`${existingPath}\` (remova [novo] se for edição ou verifique para não sobrescrever).`);
      }
    });
  }
  return out;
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
    out.push(`Teste(s) relacionado(s) fora do diretório de produção não listado(s) em ## Arquivos: ${related.slice(0, 4).map((p) => `\`${p}\``).join(', ')} — inclua em ## Arquivos para evitar bloqueio no guard-path.`);
  } else if (existingTests.every((tp) => separateTestDirPattern.test(tp))) {
    out.push('Nenhum arquivo de teste listado em ## Arquivos; este repositório concentra testes em diretório separado (fora da cobertura automática de testes companheiros) — inclua o arquivo *.test.* alvo para evitar bloqueio no guard-path.');
  }
  return out;
}

function collectContractPreflightWarnings({ repositoryRoot, targetLines, authorizedPaths, sourceRoots, protectedPaths }) {
  return [
    ...collectExistingNewFileWarnings(repositoryRoot, targetLines, sourceRoots),
    ...collectMissingTestWarnings(repositoryRoot, authorizedPaths, sourceRoots, protectedPaths),
  ];
}

function readContractInputForVerification(contractPath, repositoryRoot) {
  const contractRead = readSafeContractText(contractPath, { repositoryRoot });
  if (contractRead.status === 'MISSING') {
    return {
      ok: false,
      markdown: '',
      earlyResult: {
        ok: false,
        failureCode: 'CONTRACT_MISSING',
        errors: [`Contrato não encontrado em ${contractPath}`],
        warnings: [],
        authorizedPaths: [],
        workspaceFreshness: 'NO_CONTRACT',
      },
    };
  }
  if (contractRead.status !== 'OK') {
    return {
      ok: false,
      markdown: '',
      earlyResult: {
        ok: false,
        failureCode: 'CONTRACT_UNSAFE',
        errors: ['Contrato não pode ser symlink ou não-arquivo.'],
        warnings: [],
        authorizedPaths: [],
        workspaceFreshness: 'NO_CONTRACT',
      },
    };
  }
  const markdown = contractRead.text ?? '';
  if (markdown.trim().length === 0) {
    return {
      ok: false,
      markdown: '',
      earlyResult: {
        ok: false,
        failureCode: 'CONTRACT_EMPTY',
        errors: ['Contrato está vazio.'],
        warnings: [],
        authorizedPaths: [],
        workspaceFreshness: 'NO_CONTRACT',
      },
    };
  }
  return { ok: true, markdown, earlyResult: null };
}

function validateRequiredContractStructure(sections, markdown, lines, errors) {
  const headings = sections.map((s) => s.heading);
  const hasScope = headings.some((h) => /(?:escopo|scope|objetivo)/iu.test(h));
  const targetLines = extractTargetSection(sections);
  const hasFiles = targetLines !== null;
  const hasCasesHeading = collectSectionLines(sections, casesHeadingPattern) !== null;

  if (!hasScope) errors.push('Seção obrigatória ausente: Escopo (ou Objetivo).');
  if (!hasFiles) errors.push('Seção obrigatória ausente: Arquivos-alvo (ex.: "## Arquivos").');
  if (!hasCasesHeading) errors.push('Seção obrigatória ausente: Casos de prova (Dado / Quando / Então).');

  const completeScenarios = countContractScenarios(markdown);
  if (completeScenarios < 2) {
    errors.push(`Exige ao menos 2 cenários completos Dado:/Quando:/Então: (sucesso e falha/limite; use rótulos com ":" em linhas separadas, ex.: "- Dado: ... / - Quando: ... / - Então: ..."); encontrados: ${completeScenarios}.`);
  }
  const scenarioIds = extractScenarioIds(markdown);
  if (completeScenarios > 0 && scenarioIds.length < completeScenarios) {
    errors.push(`Exige ao menos 1 ID único AC-* por cenário em Casos de prova (${completeScenarios} cenário(s), ${scenarioIds.length} ID(s) AC-* encontrados).`);
  }

  lines.forEach((line, idx) => {
    if (hasPendingMarker(line)) {
      errors.push(`Marcador pendente encontrado em contract.md:L${idx + 1}: "${line.trim().slice(0, 80)}"`);
    }
  });
  return { targetLines, hasFiles, completeScenarios };
}

function validateTargetCandidateBoundary(candidate, repositoryRoot, effectiveRoots, protectedPaths) {
  if (candidate.endsWith('/')) {
    const normalizedDir = normalizeRepoRelativePath(repositoryRoot, candidate.slice(0, -1));
    if (!normalizedDir || !isEditableProductPath(normalizedDir, effectiveRoots, protectedPaths)) {
      return `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) na seção de arquivos: "${candidate}"`;
    }
    return `Diretório genérico não permitido na seção de arquivos (liste arquivos específicos em ${sourceRootsLabel(effectiveRoots)}): "${candidate}"`;
  }
  const normalized = normalizeRepoRelativePath(repositoryRoot, candidate);
  if (!normalized || !isEditableProductPath(normalized, effectiveRoots, protectedPaths) || effectiveRoots.includes(normalized)) {
    return `Arquivo fora da fronteira de produto (${sourceRootsLabel(effectiveRoots)}) na seção de arquivos: "${candidate}"`;
  }
  return null;
}

function validateTargetSectionBoundaries(targetLines, repositoryRoot, effectiveRoots, protectedPaths) {
  const errors = [];
  if (!targetLines) return errors;
  for (const line of targetLines) {
    if (outOfScopeLinePattern.test(line) || readOnlyLinePattern.test(line)) continue;
    if (forbiddenPathPattern.test(line)) {
      errors.push(`Violação de fronteira na seção de arquivos: "${line.trim().slice(0, 80)}"`);
      continue;
    }
    for (const candidate of extractTargetSectionCandidates(line, repositoryRoot)) {
      const boundaryError = validateTargetCandidateBoundary(candidate, repositoryRoot, effectiveRoots, protectedPaths);
      if (boundaryError) errors.push(boundaryError);
    }
  }
  return errors;
}

function validateSymbolInLineSlice({ refPath, line, lineNum, match, fileLines, startLine, endLine, symbolCache }) {
  const symMatch = line.slice(0, match.index).match(symbolBeforeRefPattern);
  if (!symMatch) return null;
  const symbolName = symMatch[1];
  const sliceText = fileLines.slice(startLine - 1, endLine).join('\n');
  const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(symbolName)}(?![A-Za-z0-9_$])`, 'u');
  if (symRe.test(sliceText)) return null;

  if (!symbolCache.has(refPath)) {
    symbolCache.set(refPath, extractFileSymbols(refPath, fileLines.join('\n')));
  }
  const insideAstSpan = symbolCache.get(refPath).some((s) =>
    s.name === symbolName && s.startLine <= startLine && endLine <= (s.endLine ?? s.startLine),
  );
  if (insideAstSpan) return null;
  return `Símbolo '${symbolName}' não encontrado em ${refPath}:L${startLine}${match[3] ? `-L${endLine}` : ''} (contract.md:L${lineNum})`;
}

function validateExistingFileLineRange({
  repositoryRoot, refPath, absPath, line, lineNum, match, startLine, endLine, lineCache, symbolCache,
}) {
  if (!lineCache.has(refPath)) {
    const readRes = readSafeUtf8Text(absPath, { repositoryRoot, maxBytes: defaultMaxSafeReadBytes });
    if (readRes.status !== 'OK' || readRes.text === null) {
      return `Referência aponta para symlink ou não-arquivo em contract.md:L${lineNum}: ${refPath}`;
    }
    lineCache.set(refPath, readRes.text.split('\n'));
  }
  const fileLines = lineCache.get(refPath);
  const totalLines = fileLines.length;
  if (startLine < 1 || endLine < startLine || endLine > totalLines) {
    return `Faixa de linhas inválida em contract.md:L${lineNum}: ${refPath}:L${startLine}${match[3] ? `-L${endLine}` : ''} (arquivo tem ${totalLines} linhas)`;
  }
  return validateSymbolInLineSlice({ refPath, line, lineNum, match, fileLines, startLine, endLine, symbolCache });
}

function validateMissingFileRef({ refPath, lineNum, startLine, endLine, lineIsNew, newPathSet }) {
  if (startLine !== null && endLine !== null) {
    return `Referência com linha para arquivo inexistente em contract.md:L${lineNum}: ${refPath}:L${startLine}`;
  }
  if (!lineIsNew && !newPathSet.has(refPath)) {
    return `Arquivo inexistente sem marcação [novo] em contract.md:L${lineNum}: ${refPath}`;
  }
  return null;
}

function validateDirectoryRef(refPath, ctx) {
  const absDir = assertInsideRepo(ctx.repositoryRoot, refPath);
  if (!absDir || (!existsSync(absDir) && !ctx.lineIsNew)) {
    return `Diretório inexistente citado em contract.md:L${ctx.lineNum}: ${refPath}`;
  }
  return null;
}

function validateExistingFileRef(refPath, absPath, match, ctx) {
  const stats = lstatSync(absPath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return `Referência aponta para symlink ou não-arquivo em contract.md:L${ctx.lineNum}: ${refPath}`;
  }
  const startLine = match[2] ? Number.parseInt(match[2], 10) : null;
  const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
  if (startLine === null || endLine === null) return null;
  return validateExistingFileLineRange({
    repositoryRoot: ctx.repositoryRoot,
    refPath,
    absPath,
    line: ctx.line,
    lineNum: ctx.lineNum,
    match,
    startLine,
    endLine,
    lineCache: ctx.lineCache,
    symbolCache: ctx.symbolCache,
  });
}

function validateSingleFileLineRef(match, ctx) {
  const refPath = (match[1] ?? '').replace(/[.,;:!?)]+$/u, '');
  if (!refPath || ctx.bareRootSet.has(refPath)) return null;
  if (refPath.endsWith('/')) return validateDirectoryRef(refPath, ctx);

  const resolved = resolveSafePathInRoot(refPath, ctx.repositoryRoot);
  if (!resolved.ok || !resolved.canonicalPath) {
    if (resolved.reason === 'symlink_leaf' || resolved.reason === 'symlink_ancestor') {
      return `Referência aponta para symlink ou não-arquivo em contract.md:L${ctx.lineNum}: ${refPath}`;
    }
    return `Caminho inválido fora do repositório em contract.md:L${ctx.lineNum}: ${refPath}`;
  }
  const absPath = resolved.canonicalPath;

  if (!existsSync(absPath)) {
    const startLine = match[2] ? Number.parseInt(match[2], 10) : null;
    const endLine = match[3] ? Number.parseInt(match[3], 10) : startLine;
    return validateMissingFileRef({
      refPath, lineNum: ctx.lineNum, startLine, endLine, lineIsNew: ctx.lineIsNew, newPathSet: ctx.newPathSet,
    });
  }
  return validateExistingFileRef(refPath, absPath, match, ctx);
}

function validatePhysicalLineRefs({ repositoryRoot, lines, effectiveRoots, newPaths }) {
  const errors = [];
  const newPathSet = new Set(newPaths);
  const lineCache = new Map();
  const symbolCache = new Map();
  const refRoots = [...effectiveRoots.filter((r) => r !== '.'), 'src', 'app', 'lib'];
  const refRootAlt = buildRootPrefixAlternation(refRoots);
  const rootFileAlt = effectiveRoots.includes('.') ? '|(?:[A-Za-z0-9_-]+\\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9]+)+' : '';
  const srcRefPattern = new RegExp(`(?<![A-Za-z0-9_./-])((?:${refRootAlt})\\/[A-Za-z0-9_./-]+${rootFileAlt})(?::L?(\\d+)(?:-L?(\\d+))?)?`, 'gu');
  const bareRootSet = new Set(refRoots.map((r) => `${r}/`));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const ctx = {
      repositoryRoot, line, lineNum: i + 1, lineIsNew: newFileHintPattern.test(line), bareRootSet, newPathSet, lineCache, symbolCache,
    };
    for (const match of line.matchAll(srcRefPattern)) {
      const err = validateSingleFileLineRef(match, ctx);
      if (err) errors.push(err);
    }
  }
  return errors;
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

function collectArchitectureRuleErrors(repositoryRoot, markdown) {
  const archRules = loadArchitectureRulesOrNull(repositoryRoot);
  return archRules === null
    ? ['ARCHITECTURE.md inválido, symlink ou acima do limite seguro.']
    : findContractArchitectureViolations(archRules, markdown);
}

/**
 * Verificação puramente mecânica do contract.md (0 tokens):
 * - seções mínimas obrigatórias + casos Dado/Quando/Então;
 * - zero marcadores pendentes ([PENDENTE], PENDING_Q*, TBD, TODO);
 * - fronteira unificada com guard-path e check (somente arquivos dentro de effectiveRoots em ## Arquivos);
 * - existência física de arquivos e faixas path:Ln-Lm nas raízes de produto (salvo skipFileLineChecks).
 * @param {{
 *   repositoryRoot: string,
 *   contractPath: string,
 *   expectedSnapshotDigest?: string | null,
 *   sourceRoots?: string[] | null,
 *   skipFileLineChecks?: boolean,
 * }} options
 */
export function verifyContractMarkdown({
  repositoryRoot,
  contractPath,
  expectedSnapshotDigest = null,
  sourceRoots = null,
  skipFileLineChecks = false,
}) {
  const input = readContractInputForVerification(contractPath, repositoryRoot);
  if (input.earlyResult) return input.earlyResult;

  const { markdown } = input;
  const errors = [];
  const warnings = [];
  const effectiveRoots = resolveSourceRoots(repositoryRoot, sourceRoots);
  const projectConfig = loadProjectConfig(repositoryRoot);
  const protectedPaths = projectConfig.protectedPaths;
  const sections = splitMarkdownSections(markdown);
  const lines = markdown.split('\n');

  const { targetLines, hasFiles, completeScenarios } = validateRequiredContractStructure(sections, markdown, lines, errors);
  errors.push(...validateTargetSectionBoundaries(targetLines, repositoryRoot, effectiveRoots, protectedPaths));

  const { authorizedPaths, newPaths } = extractAuthorizedPaths(markdown, effectiveRoots, repositoryRoot, protectedPaths);
  if (hasFiles && authorizedPaths.length === 0) {
    errors.push(`Seção de arquivos não declara nenhum caminho autorizado dentro da fronteira (${sourceRootsLabel(effectiveRoots)}).`);
  }

  if (!skipFileLineChecks) {
    errors.push(...validatePhysicalLineRefs({ repositoryRoot, lines, effectiveRoots, newPaths }));
    warnings.push(...collectContractPreflightWarnings({
      repositoryRoot, targetLines, authorizedPaths, sourceRoots: effectiveRoots, protectedPaths,
    }));
  }

  const riskEval = evaluateEffectiveContractRisk({
    markdown,
    authorizedPaths,
    repositoryRoot,
    sensitivePaths: projectConfig.sensitivePaths,
  });
  if (riskEval.error) errors.push(riskEval.error);
  if (riskEval.elevated) {
    const signalCodes = riskEval.signals.map((signal) => signal.code).join(', ');
    warnings.push(`Risco efetivo elevado automaticamente de normal para high por sinais determinísticos (${signalCodes}); revisão independente S4.1 obrigatória.`);
  }
  errors.push(...collectArchitectureRuleErrors(repositoryRoot, markdown));

  const freshness = inspectWorkspaceFreshness(repositoryRoot, expectedSnapshotDigest);
  if (freshness.workspaceFreshness === 'CHANGED_SINCE_BASELINE') {
    warnings.push(`Código de produto foi alterado desde o último ${aegisCommand} brief; rode ${aegisCommand} brief novamente se o contexto ficou defasado.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    authorizedPaths,
    authorizedPathLineCounts: collectAuthorizedPathLineCounts(repositoryRoot, authorizedPaths),
    scenarioCount: completeScenarios,
    risk: riskEval.risk,
    declaredRisk: riskEval.declaredRisk,
    inferredRisk: riskEval.inferredRisk,
    riskSignals: riskEval.signals,
    contractText: markdown,
    sourceRoots: effectiveRoots,
    workspaceFreshness: freshness.workspaceFreshness,
  };
}

const architectureErrorPattern = /^(?:Violação de [A-Z0-9_-]+ em contract\.md:|ARCHITECTURE\.md inválido)/u;

const verifyContractFixHints = new Map([
  ['HUMAN_SEAL_REQUIRED', () => `Rode ${buildContractSealFlow()} e peça ao humano para selar no terminal com ${aegisCommand} verify-contract.`],
  ['CONTRACT_MISSING', () => `Crie .harness/runtime/contract.md e valide com ${aegisCommand} verify-contract --dry-run.`],
  ['CONTRACT_UNSAFE', () => 'Substitua .harness/runtime/contract.md por um arquivo regular válido dentro do repositório.'],
  ['CONTRACT_EMPTY', () => 'Preencha .harness/runtime/contract.md com Escopo, Arquivos, Decisões e Casos de prova (AC-1..N).'],
  ['CONTRACT_HEAD_MISMATCH', () => `Rode ${aegisCommand} brief novamente antes de validar e selar o contrato.`],
  ['CONTRACT_CONTINUITY_FAILED', () => "Restaure o AC-* removido ou declare '- Aposenta AC-N: <motivo>' em ## Decisões."],
  ['CONTRACT_REVIEW_REQUIRED', () => `Registre a revisão S4.1 com ${aegisCommand} record-review PASS (ou reviewer independente em risco alto).`],
  ['CONTRACT_ARCHITECTURE_VIOLATION', () => `Corrija a violação de ARCHITECTURE.md no contrato e revalide com ${aegisCommand} verify-contract --dry-run.`],
  ['CONTRACT_INVALID', () => `Corrija os erros reportados em .harness/runtime/contract.md e revalide com ${aegisCommand} verify-contract --dry-run.`],
]);

/**
 * @param {any} result
 * @param {string | null} [explicitCode]
 */
function classifyContractFailureCode(result, explicitCode = null) {
  const candidate = explicitCode ?? result?.failureCode ?? null;
  if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  if (errors.some((e) => typeof e === 'string' && architectureErrorPattern.test(e))) {
    return 'CONTRACT_ARCHITECTURE_VIOLATION';
  }
  return 'CONTRACT_INVALID';
}

function resolveOutcomeCode(result, dryRun, code) {
  if (result?.ok) return dryRun ? 'CONTRACT_DRY_RUN_PASS' : 'CONTRACT_VERIFIED';
  return classifyContractFailureCode(result, code);
}

function resolveOutcomeFixHint(ok, resolvedCode) {
  if (ok) return null;
  const builder = verifyContractFixHints.get(resolvedCode) ?? verifyContractFixHints.get('CONTRACT_INVALID');
  return builder ? builder() : null;
}

function normalizeArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * Classifica o desfecho determinístico (`code` + `fixHint`) de `verify-contract`
 * para saída estruturada (`--json`) e remediação acionável na CLI.
 * @param {{ result?: any, dryRun?: boolean, code?: string | null }} [options]
 */
export function buildVerifyContractOutcome({ result = null, dryRun = false, code = null } = {}) {
  const data = result ?? {};
  const ok = Boolean(data.ok);
  const resolvedCode = resolveOutcomeCode(data, dryRun, code);
  return {
    ok,
    dryRun: Boolean(dryRun),
    code: resolvedCode,
    fixHint: resolveOutcomeFixHint(ok, resolvedCode),
    errors: normalizeArray(data.errors),
    warnings: normalizeArray(data.warnings),
    authorizedPaths: normalizeArray(data.authorizedPaths),
    scenarioCount: Number.isInteger(data.scenarioCount) ? data.scenarioCount : 0,
    risk: data.risk ?? null,
    declaredRisk: data.declaredRisk ?? data.risk ?? null,
    inferredRisk: data.inferredRisk ?? null,
    riskSignals: normalizeArray(data.riskSignals),
    workspaceFreshness: data.workspaceFreshness ?? null,
  };
}
