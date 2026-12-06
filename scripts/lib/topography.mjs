import { isFallbackOnlyEvidence, sourceEvidenceByteLimit, stripDiacritics } from './source_evidence.mjs';
import { isProductTestPath, splitRootRelativePath } from './workspace_observer.mjs';

const silenceStopwords = new Set([
  'para', 'com', 'sem', 'sob', 'sobre', 'entre', 'como', 'onde', 'quando',
  'mais', 'menos', 'cada', 'todo', 'toda', 'todos', 'todas', 'outro', 'outra',
  'mesmo', 'mesma', 'deve', 'devem', 'pode', 'podem', 'sera', 'serao', 'esse',
  'essa', 'esses', 'essas', 'este', 'esta', 'estes', 'estas', 'aquele', 'aquela',
  'qual', 'quais', 'pelo', 'pela', 'pelos', 'pelas', 'fazer', 'gerar', 'criar',
  'alterar', 'remover', 'atualizar', 'incluir', 'permitir', 'calcular', 'executar',
]);

const symbolKindPriority = {
  FUNCTION: 0,
  CLASS: 1,
  CONST: 2,
  INTERFACE: 3,
  TYPE_ALIAS: 4,
  ENUM: 5,
  VARIABLE: 6,
};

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
  if (!discovery || discovery.status !== 'SOURCE_OBSERVED') return false;

  const textFiles = (discovery.files ?? []).filter((f) => f.kind === 'UTF8_TEXT');
  const totalBytes = textFiles.reduce((acc, f) => acc + f.bytes, 0);
  if (totalBytes <= sourceEvidenceByteLimit) return false;
  if ((discovery.workspaceSkeleton?.symbolCount ?? 0) === 0) return false;

  if (lexicalSilence || sourceEvidence.length === 0 || isFallbackOnlyEvidence(sourceEvidence)) return true;

  // Se o discovery já selecionou >= 4 arquivos distintos relevantes, não há silêncio léxico.
  const distinctEvidenceFiles = new Set(sourceEvidence.map((e) => e.path)).size;
  if (distinctEvidenceFiles >= 4) return false;

  const sourceRoots = discovery.sourceRoots ?? (discovery.sourceRoot ? discovery.sourceRoot.split(',') : ['src']);
  const coveredSubdirs = new Set();
  for (const entry of sourceEvidence) {
    const { rel } = splitRootRelativePath(entry.path, sourceRoots);
    const relParts = rel.split('/').filter(Boolean);
    if (relParts.length > 1) {
      coveredSubdirs.add(relParts[0]);
    }
  }
  if (coveredSubdirs.size > 1) return false;

  const intentWords = stripDiacritics(intent)
    .split(/[^a-z0-9_$-]+/i)
    .filter((w) => w.length >= 4);
  const domainWords = intentWords.filter((w) => !silenceStopwords.has(w));
  if (domainWords.length === 0) return true;

  const deliveredContent = sourceEvidence.map((e) => (e.content ?? '').toLowerCase()).join(' ');
  const coveredWordsCount = domainWords.filter((dw) => deliveredContent.includes(dw)).length;
  return (coveredWordsCount / domainWords.length) < 0.35;
}

/**
 * Amostragem panorâmica compacta de todo o repositório (até 2 símbolos por arquivo,
 * distribuída em round-robin por diretório para eliminar viés alfabético).
 */
export function buildTopographicalMap(workspaceSkeleton, maxSymbolsPerFile = 2, maxTotalSymbols = 150) {
  const symbolsByPath = new Map();
  const hasProdSymbols = (workspaceSkeleton?.symbols ?? []).some((s) => s.path && !isProductTestPath(s.path));
  for (const sym of workspaceSkeleton?.symbols ?? []) {
    if (!sym.path || !sym.name) continue;
    if (hasProdSymbols && isProductTestPath(sym.path)) continue;
    if (!symbolsByPath.has(sym.path)) symbolsByPath.set(sym.path, []);
    symbolsByPath.get(sym.path).push(sym);
  }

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

  const queues = [...queuesByDir.values()];
  const cursors = queues.map(() => 0);
  const topography = {};
  let count = 0;
  let progressed = true;
  while (count < maxTotalSymbols && progressed) {
    progressed = false;
    for (let i = 0; i < queues.length && count < maxTotalSymbols; i += 1) {
      if (cursors[i] >= queues[i].length) continue;
      const [path, names] = queues[i][cursors[i]];
      cursors[i] += 1;
      topography[path] = names;
      count += names.length;
      progressed = true;
    }
  }
  return topography;
}
