import { compareCodeUnits } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';

const scanLimitReasons = new Set(['TOO_LARGE', 'FILE_LIMIT_REACHED', 'ENTRY_LIMIT_REACHED', 'BYTE_BUDGET_EXCEEDED']);
const uniqueSorted = (values) => [...new Set(values.filter(Boolean))].sort(compareCodeUnits);

function collectIncompleteReasons({ discovery, discoveryCtx, partialCoverage, nonAstCodeExts }) {
  return uniqueSorted([
    partialCoverage && 'partial_coverage',
    partialCoverage && discoveryCtx?.uncoveredTerms?.length > 0 && 'uncovered_intent_terms',
    nonAstCodeExts.length > 0 && 'degraded_ast_extensions',
    discovery.status === 'NO_TEXT_SOURCE' && 'no_text_source',
    discovery.status === 'EMPTY_SOURCE' && 'empty_source',
    ...(discovery.ignoredEntries ?? [])
      .filter(({ reason }) => scanLimitReasons.has(reason))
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

function normalizeCandidates(candidateDetails, referencedPathsNotDiscovered, previousCandidatePaths) {
  const byPath = new Map(candidateDetails.map((candidate) => [candidate.path, { ...candidate }]));
  for (const path of referencedPathsNotDiscovered) {
    if (!byPath.has(path)) byPath.set(path, { path, role: 'considered', anchors: [path] });
  }
  for (const path of previousCandidatePaths) {
    const current = byPath.get(path);
    if (current) current.anchors = [...(current.anchors ?? []), 'previous_brief_scope'];
    else byPath.set(path, { path, role: 'considered', anchors: ['previous_brief_scope'] });
  }
  const roleOrder = { selected: 0, next: 1, considered: 2 };
  return [...byPath.values()]
    .sort((a, b) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9)
      || (b.score ?? -1) - (a.score ?? -1) || compareCodeUnits(a.path, b.path))
    .slice(0, 12)
    .map(({ path, role, anchors }) => ({ path, role, anchors: uniqueSorted(anchors ?? []) }));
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
export function buildDiscoveryAssessment(options) {
  const {
    discovery, discoveryCtx, excerptedPaths, truncatedPaths, referencedPathsNotDiscovered,
    candidateDetails, structuralScans, topography, nonAstCodeExts, previousCandidatePaths,
  } = {
    truncatedPaths: [], referencedPathsNotDiscovered: [], candidateDetails: [], structuralScans: [],
    topography: null, nonAstCodeExts: [], previousCandidatePaths: [], ...options,
  };
  const partialCoverage = Boolean(discoveryCtx?.partialCoverage && !topography);
  const noEvidence = excerptedPaths.length === 0 && !structuralScans.some((scan) => (scan.totalHits ?? 0) > 0);
  const incomplete = collectIncompleteReasons({ discovery, discoveryCtx, partialCoverage, nonAstCodeExts });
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
