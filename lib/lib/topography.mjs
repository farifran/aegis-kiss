import { discoveryStopwords, isFallbackOnlyEvidence, sourceEvidenceByteLimit, stripDiacritics } from './source_evidence.mjs';
import { isProductTestPath, splitRootRelativePath } from './workspace_observer.mjs';

export const symbolKindPriority = {
  FUNCTION: 0,
  CLASS: 1,
  CONST: 2,
  INTERFACE: 3,
  TYPE_ALIAS: 4,
  ENUM: 5,
  VARIABLE: 6,
};

function isLargeObservedWorkspace(discovery) {
  if (!discovery || discovery.status !== 'SOURCE_OBSERVED') return false;
  const textFiles = (discovery.files ?? []).filter((f) => f.kind === 'UTF8_TEXT');
  const totalBytes = textFiles.reduce((acc, f) => acc + f.bytes, 0);
  if (totalBytes <= sourceEvidenceByteLimit) return false;
  return (discovery.workspaceSkeleton?.symbolCount ?? 0) > 0;
}

function countCoveredSubdirs(sourceEvidence, discovery) {
  const sourceRoots = discovery.sourceRoots ?? (discovery.sourceRoot ? discovery.sourceRoot.split(',') : ['src']);
  const coveredSubdirs = new Set();
  for (const entry of sourceEvidence) {
    const parts = splitRootRelativePath(entry.path, sourceRoots).rel.split('/').filter(Boolean);
    if (parts.length > 1) coveredSubdirs.add(parts[0]);
  }
  return coveredSubdirs.size;
}

function hasLowDomainWordCoverage(intent, sourceEvidence) {
  const domainWords = stripDiacritics(intent)
    .split(/[^a-z0-9_$-]+/i)
    .filter((w) => w.length >= 4 && !discoveryStopwords.has(w));
  if (domainWords.length === 0) return true;
  const deliveredContent = sourceEvidence.map((e) => (e.content ?? '').toLowerCase()).join(' ');
  const coveredCount = domainWords.filter((dw) => deliveredContent.includes(dw)).length;
  return (coveredCount / domainWords.length) < 0.35;
}

function hasLexicalSilenceEvidence(lexicalSilence, sourceEvidence) {
  return lexicalSilence || sourceEvidence.length === 0 || isFallbackOnlyEvidence(sourceEvidence);
}

/**
 * Avalia se o brief deve incluir um mapa topográfico panorâmico (< 4 KB)
 * para o próprio agente da IDE resolver silêncio léxico em repositórios grandes.
 */
export function shouldShowTopography({
  intent = '',
  discovery,
  sourceEvidence = [],
  explicitTargetPaths = [],
  lexicalSilence = false,
}) {
  if (Array.isArray(explicitTargetPaths) && explicitTargetPaths.length > 0) return false;
  if (!isLargeObservedWorkspace(discovery)) return false;
  if (hasLexicalSilenceEvidence(lexicalSilence, sourceEvidence)) return true;

  // Se o discovery já selecionou >= 4 arquivos distintos relevantes, não há silêncio léxico.
  if (new Set(sourceEvidence.map((e) => e.path)).size >= 4) return false;
  if (countCoveredSubdirs(sourceEvidence, discovery) > 1) return false;

  return hasLowDomainWordCoverage(intent, sourceEvidence);
}

function groupSymbolsByPath(workspaceSkeleton) {
  const symbols = workspaceSkeleton?.symbols ?? [];
  const hasProdSymbols = symbols.some((s) => s.path && !isProductTestPath(s.path));
  const symbolsByPath = new Map();
  for (const sym of symbols) {
    if (!sym.path || !sym.name) continue;
    if (hasProdSymbols && isProductTestPath(sym.path)) continue;
    if (!symbolsByPath.has(sym.path)) symbolsByPath.set(sym.path, []);
    symbolsByPath.get(sym.path).push(sym);
  }
  return symbolsByPath;
}

function buildDirQueues(symbolsByPath, maxSymbolsPerFile) {
  const queuesByDir = new Map();
  for (const [path, syms] of symbolsByPath.entries()) {
    const exported = syms.filter((s) => s.exported);
    const pool = [...(exported.length > 0 ? exported : syms)].sort(
      (a, b) => (symbolKindPriority[a.kind] ?? 9) - (symbolKindPriority[b.kind] ?? 9),
    );
    const chosen = pool.slice(0, maxSymbolsPerFile).map((s) => s.name);
    if (chosen.length === 0) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
    if (!queuesByDir.has(dir)) queuesByDir.set(dir, []);
    queuesByDir.get(dir).push([path, chosen]);
  }
  return [...queuesByDir.values()];
}

function drainQueuesRoundRobin(queues, maxTotalSymbols) {
  const cursors = queues.map(() => 0);
  const topography = {};
  let count = 0;
  let progressed = true;
  while (count < maxTotalSymbols && progressed) {
    progressed = false;
    for (let i = 0; i < queues.length && count < maxTotalSymbols; i += 1) {
      const queue = queues[i];
      const cursor = cursors[i] ?? 0;
      const entry = queue?.[cursor];
      if (!entry) continue;
      cursors[i] = cursor + 1;
      const [path, names] = entry;
      topography[path] = names;
      count += names.length;
      progressed = true;
    }
  }
  return topography;
}

/**
 * Amostragem panorâmica compacta de todo o repositório (até 2 símbolos por arquivo,
 * distribuída em round-robin por diretório para eliminar viés alfabético).
 */
export function buildTopographicalMap(workspaceSkeleton, maxSymbolsPerFile = 2, maxTotalSymbols = 150) {
  const symbolsByPath = groupSymbolsByPath(workspaceSkeleton);
  const queues = buildDirQueues(symbolsByPath, maxSymbolsPerFile);
  return drainQueuesRoundRobin(queues, maxTotalSymbols);
}
