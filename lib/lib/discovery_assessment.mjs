import { compareCodeUnits } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';

const scanLimitReasons = new Set(['TOO_LARGE', 'FILE_LIMIT_REACHED', 'ENTRY_LIMIT_REACHED', 'BYTE_BUDGET_EXCEEDED']);
const uniqueSorted = (values) => [...new Set(values.filter(Boolean))].sort(compareCodeUnits);
const roleOrder = { selected: 0, next: 1, considered: 2 };
// Entradas vindas de outros módulos/cache: não-array vira [], nunca quebra nem itera string.
const asArray = (value) => (Array.isArray(value) ? value : []);
const asStringArray = (value) => asArray(value).filter((item) => typeof item === 'string' && item.length > 0);
const finiteScore = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function collectIncompleteReasons({ discovery, discoveryCtx, partialCoverage, nonAstCodeExts, degradedSkeletonFiles }) {
  return uniqueSorted([
    partialCoverage && 'partial_coverage',
    partialCoverage && asArray(discoveryCtx?.uncoveredTerms).length > 0 && 'uncovered_intent_terms',
    nonAstCodeExts.length > 0 && 'degraded_ast_extensions',
    degradedSkeletonFiles.length > 0 && 'degraded_skeleton_files',
    discovery.status === 'NO_TEXT_SOURCE' && 'no_text_source',
    discovery.status === 'EMPTY_SOURCE' && 'empty_source',
    ...asArray(discovery.ignoredEntries)
      .filter((entry) => entry && scanLimitReasons.has(entry.reason))
      .map(({ reason }) => `scan_limit:${reason.toLowerCase()}`),
  ]);
}

function collectUnknownReasons({ discoveryCtx, noEvidence, topography, referencedPathsNotDiscovered }) {
  if (!noEvidence) return [];
  return uniqueSorted([
    discoveryCtx?.lexicalSilence && 'lexical_silence',
    !discoveryCtx?.hasStrongMatch && 'no_strong_match',
    'no_selected_evidence',
    topography && Object.keys(topography).length > 0 && 'topography_fallback',
    referencedPathsNotDiscovered.length > 0 && 'referenced_path_not_discovered',
  ]);
}

function resolveStatus(discovery, incomplete, noEvidence) {
  if (noEvidence) return ['NO_TEXT_SOURCE', 'EMPTY_SOURCE'].includes(discovery.status) ? 'NOT_APPLICABLE' : 'UNKNOWN';
  const truncated = incomplete.some((reason) => reason === 'partial_coverage'
    || (reason.startsWith('scan_limit:') && reason !== 'scan_limit:too_large'));
  return truncated ? 'INCOMPLETE' : 'CANDIDATES';
}

function mergeCandidate(byPath, candidate) {
  if (!candidate || typeof candidate.path !== 'string' || candidate.path.length === 0) return;
  const role = roleOrder[candidate.role] === undefined ? 'considered' : candidate.role;
  const score = finiteScore(candidate.score);
  const anchors = asStringArray(candidate.anchors);
  const current = byPath.get(candidate.path);
  if (!current) {
    byPath.set(candidate.path, { path: candidate.path, role, score, anchors });
    return;
  }
  // Duplicado não rebaixa: melhor papel, maior score, âncoras unidas.
  if (roleOrder[role] < roleOrder[current.role]) current.role = role;
  if (score !== null && (current.score === null || score > current.score)) current.score = score;
  current.anchors = [...current.anchors, ...anchors];
}

function normalizeCandidates(candidateDetails, referencedPathsNotDiscovered, previousCandidatePaths) {
  const byPath = new Map();
  for (const candidate of asArray(candidateDetails)) mergeCandidate(byPath, candidate);
  for (const path of asStringArray(referencedPathsNotDiscovered)) {
    if (!byPath.has(path)) byPath.set(path, { path, role: 'considered', score: null, anchors: [path] });
  }
  for (const path of asStringArray(previousCandidatePaths)) {
    const current = byPath.get(path);
    if (current) current.anchors = [...current.anchors, 'previous_brief_scope'];
    else byPath.set(path, { path, role: 'considered', score: null, anchors: ['previous_brief_scope'] });
  }
  return [...byPath.values()]
    .sort((a, b) => roleOrder[a.role] - roleOrder[b.role]
      || (b.score ?? -1) - (a.score ?? -1) || compareCodeUnits(a.path, b.path))
    .slice(0, 12)
    .map(({ path, role, anchors }) => ({ path, role, anchors: uniqueSorted(anchors) }));
}

function buildDiscoveryNextAction(status, candidates) {
  if (status === 'UNKNOWN') {
    const topPaths = candidates.slice(0, 3).map((c) => c.path);
    const command = topPaths.length > 0
      ? `${aegisCommand} "<demanda>" --files ${topPaths.join(',')}`
      : `${aegisCommand} "<demanda>" --files <caminho1,caminho2>`;
    const hint = topPaths.length > 0
      ? `Re-execute com \`--files\` apontando para os alvos (ex.: ${topPaths.map((p) => `\`${p}\``).join(', ')}) ou cite o caminho exato na demanda.`
      : `Re-execute com \`${aegisCommand} "<demanda>" --files <caminho1,caminho2>\` ou cite o arquivo/símbolo exato na demanda.`;
    return { kind: 'narrow_discovery', command, hint };
  }
  if (status === 'INCOMPLETE') {
    const extraPaths = candidates.filter((c) => c.role !== 'selected').slice(0, 3).map((c) => c.path);
    const command = extraPaths.length > 0
      ? `${aegisCommand} "<demanda>" --files ${extraPaths.join(',')}`
      : `${aegisCommand} "<demanda>" --files <caminho1,caminho2>`;
    const hint = extraPaths.length > 0
      ? `Leia diretamente os caminhos listados (${extraPaths.map((p) => `\`${p}\``).join(', ')}) ou re-execute com \`--files\` para expandir a cobertura.`
      : `Re-execute com \`${aegisCommand} "<demanda>" --files <caminho>\` para incluir arquivos fora da janela ou leia diretamente os caminhos listados.`;
    return { kind: 'expand_coverage', command, hint };
  }
  return null;
}

/**
 * Explicit Discovery state and candidates worth showing. This describes
 * selection certainty only, not semantic sufficiency.
 * @param {any} options
 */
function normalizeAssessmentOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const asObject = (value) => (value && typeof value === 'object' ? value : null);
  return {
    discovery: asObject(opts.discovery) ?? {},
    discoveryCtx: asObject(opts.discoveryCtx),
    topography: asObject(opts.topography),
    excerptedPaths: asArray(opts.excerptedPaths),
    truncatedPaths: asArray(opts.truncatedPaths),
    referencedPathsNotDiscovered: asStringArray(opts.referencedPathsNotDiscovered),
    candidateDetails: asArray(opts.candidateDetails),
    structuralScans: asArray(opts.structuralScans),
    nonAstCodeExts: asArray(opts.nonAstCodeExts),
    degradedSkeletonFiles: asArray(opts.degradedSkeletonFiles),
    previousCandidatePaths: asStringArray(opts.previousCandidatePaths),
  };
}

export function buildDiscoveryAssessment(options) {
  const {
    discovery, discoveryCtx, topography, excerptedPaths, truncatedPaths,
    referencedPathsNotDiscovered, candidateDetails, structuralScans,
    nonAstCodeExts, degradedSkeletonFiles, previousCandidatePaths,
  } = normalizeAssessmentOptions(options);
  const partialCoverage = Boolean(discoveryCtx?.partialCoverage && !topography);
  const noEvidence = excerptedPaths.length === 0 && !structuralScans.some((scan) => (scan?.totalHits ?? 0) > 0);
  const incomplete = collectIncompleteReasons({ discovery, discoveryCtx, partialCoverage, nonAstCodeExts, degradedSkeletonFiles });
  const unknown = collectUnknownReasons({ discoveryCtx, noEvidence, topography, referencedPathsNotDiscovered });
  const status = resolveStatus(discovery, incomplete, noEvidence);
  const reasons = uniqueSorted([
    ...incomplete,
    ...(status === 'UNKNOWN' ? unknown : []),
    truncatedPaths.length > 0 && 'evidence_truncated',
    referencedPathsNotDiscovered.length > 0 && excerptedPaths.length > 0 && 'referenced_path_not_discovered',
  ]);
  const candidates = normalizeCandidates(candidateDetails, referencedPathsNotDiscovered, previousCandidatePaths);
  const nextAction = buildDiscoveryNextAction(status, candidates);
  return { status, reasons, candidates, nextAction };
}
