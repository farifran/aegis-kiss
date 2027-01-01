import { Buffer } from 'node:buffer';
import { dirname, posix, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { compareCodeUnits, escapeRegex, sha256 } from './canonical_json.mjs';
import { readSafeFileBytes } from './safe_fs.mjs';
import { isProductTestPath, loadProjectConfig, splitRootRelativePath } from './workspace_observer.mjs';
import { extractAstImports } from './workspace_skeleton.mjs';
import { discoverySynonyms } from './discovery_lexicon.mjs';

export const sourceEvidenceByteLimit = 8_192;
const fullFileCapPrimary = 8_192;
const fullFileCapSecondary = 4_096;
const megaWindowCapPrimary = 6_144;
const megaWindowCapSecondary = 3_072;
const maxLargeWorkspaceFiles = 2;

const entrypointPattern = /(?:^|\/)(?:index|main|__main__|__init__|lib|mod|entrypoint|run|app)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|sh|bash|html|htm)$/iu;
const codeFilePattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|sh|bash|html|htm|css)$/iu;
const markupStylePattern = /\.(?:html|htm|css)$/iu;
const dataFilePattern = /\.(?:json|ya?ml|toml)$/iu;
// Demanda que implica assets/dados estruturados (i18n, estilo, config): libera arquivos
// nao-codigo como candidatos. Sem isso, "traducao nos idiomas" descartava locales/*.json.
const assetIntentPattern = /\b(?:locales?|i18n|css|stylesheet|json|tradu\w*|idiomas?|l[ií]nguas?|translations?|translat\w*|languages?)\b/iu;
const testHelperPathPattern = /(?:^|\/)(?:tests?|__tests__|__mocks__)\//iu;

export const isEntrypointPath = (filePath) => entrypointPattern.test(filePath);
export const stripDiacritics = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const isFallbackOnlyEvidence = (ev) => Array.isArray(ev) && ev.length === 1
  && (ev[0].selection === 'ENTRYPOINT_PREFIX' || ev[0].selection === 'FULL_SOURCE');

const shortCodeTerms = new Set(['ai', 'sw', 'db', 'ui', 'io']);

export const discoveryStopwords = new Set([
  'para', 'com', 'sem', 'sob', 'sobre', 'entre', 'como', 'onde', 'quando', 'enquanto',
  'mais', 'menos', 'cada', 'todo', 'toda', 'todos', 'todas', 'outro', 'outra', 'outros',
  'mesmo', 'mesma', 'mesmos', 'deve', 'devem', 'pode', 'podem', 'sera', 'serao', 'seja', 'sejam',
  'esse', 'essa', 'esses', 'essas', 'desse', 'dessa', 'este', 'esta', 'estes', 'estas', 'isso', 'isto',
  'aquele', 'aquela', 'qual', 'quais', 'pelo', 'pela', 'pelos', 'pelas', 'numa', 'num', 'nos', 'nas', 'dos', 'das',
  'que', 'nao', 'mas', 'nem', 'por', 'uma', 'uns', 'umas', 'seu', 'sua', 'seus', 'suas', 'tem', 'ter', 'ainda', 'alem',
  'fazer', 'gerar', 'criar', 'alterar', 'atualizar', 'atualizem', 'incluir', 'permitir', 'calcular', 'executar', 'usem',
  'garantir', 'investigar', 'projetar', 'corrigir', 'auditar', 'unificar', 'tornar', 'evitar', 'preservar', 'remova',
  'remover', 'preservando', 'removendo', 'quebrar', 'perder', 'causar', 'causem', 'funcione', 'funcionem', 'exiba', 'aceite',
  'condicao', 'risco', 'forma', 'fluxo', 'projeto', 'usuario', 'dispositivo', 'sistema', 'dados', 'aplicativo',
  'existente', 'existentes', 'antigos', 'antigas', 'novas', 'novos', 'grande', 'grandes', 'pesada', 'diretamente', 'via',
  'hoje', 'agora', 'diante', 'apenas', 'somente', 'unico', 'unica', 'antes', 'depois', 'contra', 'apos', 'pos', 'vez',
  'texto', 'plano', 'vazar', 'restaure', 'loop', 'permanente', 'permanentemente', 'silenciosa', 'vestigios',
  'comportamento', 'comparaveis', 'compativeis', 'complexidade', 'consistencia', 'observavel', 'observaveis',
  'rastreaveis', 'falsificaveis', 'pendentes', 'explicita', 'explicitas', 'explicitos', 'explicito', 'alternativas',
  'recomendacao', 'justificada', 'autorizada', 'autorizadas', 'implemente', 'examine', 'encontrar', 'provas',
  'decisoes', 'efeitos', 'trecho', 'origem', 'evidencias', 'evidencia',
  'src', 'source', 'root', 'code', 'file', 'files', 'produto', 'contrato', 'demanda', 'teste', 'testes', 'rejeitar',
  'const', 'return', 'async', 'await', 'function', 'class', 'default', 'interface', 'type',
  'local', 'global', 'value', 'values', 'item', 'items', 'name', 'names', 'options', 'result', 'results', 'helper', 'helpers', 'common', 'shared', 'utils',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'where', 'into', 'only', 'without',
  'ensure', 'audit', 'fix', 'make', 'keep', 'avoid', 'prevent', 'update', 'create', 'change', 'should', 'must', 'does',
  'revisar', 'analisar', 'verificar', 'conferir', 'melhorar', 'possivel', 'review', 'analyze', 'check', 'improve', 'possible',
  'arquivo', 'arquivos', 'caminho', 'caminhos', 'contexto', 'real', 'reais', 'dentro', 'fora', 'passar', 'deixa', 'usa', 'palavra',
  'codigo', 'linha', 'linhas', 'caso', 'casos', 'report', 'reports', 'runner', 'output',
  'string', 'strings', 'diff', 'test', 'tests', 'testing', 'spec', 'specs',
  'limite', 'limites', 'importar', 'falha', 'falhas', 'reportar', 'usar',
]);

const isAnyTestHelper = (p) => isProductTestPath(p) || testHelperPathPattern.test(p) || /vitest\.setup/iu.test(p);
const longestPrefixLen = (p, pfxs) => [...(pfxs ?? [])].reduce((m, x) => (p?.startsWith(x) && x.length > m ? x.length : m), 0);

function stripPluralSuffix(token) {
  if (token.length < 5) return token;
  if (token.endsWith('ais')) return `${token.slice(0, -3)}al`;
  if (token.endsWith('es') && !token.endsWith('tes') && !token.endsWith('les')) return token.slice(0, -1);
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) return token.slice(0, -1);
  return token;
}

function normalizeMorph(token) {
  let t = stripDiacritics(token);
  const deriv = t.replace(/(?:izacoes|izacao|izations|ization|acoes|acao|ations|ation|encias|encia|encies|ency|ence|izador|adores|ador|ator|izar|ize)$/u, '');
  if (deriv !== t && deriv.length >= 5) t = deriv;
  return stripPluralSuffix(t);
}

function splitIdentifierParts(raw) {
  if (!raw) return [];
  return raw.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/[^A-Za-zÀ-ÿ0-9]+/gu, ' ').split(/\s+/u).map(stripDiacritics).filter((p) => p.length >= 2 && !discoveryStopwords.has(p));
}

function normTokensMatch(a, queryTerm) {
  if (a === queryTerm) return 'exact';
  const minLen = Math.min(a.length, queryTerm.length);
  const maxLen = Math.max(a.length, queryTerm.length);
  return ((minLen >= 5 || (minLen === 4 && maxLen <= 5)) && (queryTerm.startsWith(a) || a.startsWith(queryTerm))) ? 'prefix' : null;
}

const tokensMatch = (codeToken, queryTerm) => normTokensMatch(normalizeMorph(codeToken), queryTerm);

const stripJsCommentsPreserveLines = (text) => text.replace(
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
  (m, str) => (str !== undefined ? str : m.replace(/[^\n]/gu, ' ')),
);

function isValidQueryTerm(canonical) {
  if (!canonical || discoveryStopwords.has(canonical)) return false;
  return canonical.length >= 3 || shortCodeTerms.has(canonical);
}

/**
 * @param {Map<string, any>} terms
 * @param {{ canonical: string, literal?: string | null, boost?: number, isCodeLit?: boolean, isSplitPart?: boolean }} spec
 */
function registerQueryTerm(terms, spec) {
  const isCodeLit = Boolean(spec.isCodeLit);
  const isSplitPart = Boolean(spec.isSplitPart);
  const boost = spec.boost ?? 1.0;
  const c = isCodeLit ? stripDiacritics(spec.canonical) : normalizeMorph(spec.canonical);
  if (!isValidQueryTerm(c)) return;
  const entry = terms.get(c) ?? { literals: new Set(), boost, isCodeLit, isSplitPart };
  entry.boost = Math.max(entry.boost, boost);
  if (isCodeLit) entry.isCodeLit = true;
  if (!isSplitPart) entry.isSplitPart = false;
  if (spec.literal) entry.literals.add(spec.literal);
  terms.set(c, entry);
}

/**
 * @param {Map<string, any>} terms
 * @param {{ word: string, boost: number, isSplitPart?: boolean }} spec
 */
function registerWord(terms, { word, boost, isSplitPart = false }) {
  const low = stripDiacritics(word);
  if (discoveryStopwords.has(low)) return;
  if (low.length >= 3 || (!isSplitPart && shortCodeTerms.has(low))) {
    registerQueryTerm(terms, { canonical: low, literal: isSplitPart ? null : low, boost, isCodeLit: false, isSplitPart });
  }
}

const excludedClausePattern = /(?:n[aã]o\s+(?:mexer|alterar|modificar|tocar)|sem\s+(?:alterar|modificar|mexer)|do\s+not\s+(?:modify|change|touch)|don't\s+(?:modify|change|touch))\s+(?:em|no|na|in)?\s*([^;\n]+?)(?:\.\s|$|;)/giu;
const excludedClauseTestPattern = new RegExp(excludedClausePattern.source, 'iu');
export const hasDeclaredExclusion = (intent) => excludedClauseTestPattern.test(intent ?? '');

// Remove cláusulas de exclusão ("não mexer em X") para o alvo excluído não
// virar termo/subdiretório de discovery nem disparar varredura estrutural.
export function stripDeclaredExclusionClauses(intent) {
  return (intent ?? '').replace(excludedClausePattern, ' ');
}

function registerIntentSynonyms(terms, raw) {
  for (const m of raw.matchAll(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9_-]{1,}/gu)) {
    const low = stripDiacritics(m[0]);
    for (const syn of discoverySynonyms.get(low) ?? []) registerWord(terms, { word: syn, boost: 0.8 });
  }
}

function extractIntentQuery(intent) {
  const raw = stripDeclaredExclusionClauses(intent);
  const terms = new Map();

  for (const m of raw.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*(?:-[A-Za-z0-9_$]+)+|_[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z0-9]+[A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*/gu)) {
    if (m[0].length < 4) continue;
    registerQueryTerm(terms, { canonical: m[0], literal: m[0], boost: 2.3, isCodeLit: true });
    const partBoost = m[0].includes('-') ? 0.65 : 0.40;
    for (const part of splitIdentifierParts(m[0])) {
      registerWord(terms, { word: part, boost: partBoost, isSplitPart: true });
    }
  }
  for (const m of raw.matchAll(/(?<![A-Za-z0-9])([345]\d{2})(?![A-Za-z0-9])/gu)) {
    registerQueryTerm(terms, { canonical: m[1], literal: m[1], boost: 1.8, isCodeLit: true });
  }
  for (const m of raw.matchAll(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9_-]{1,}/gu)) {
    if (m[0].includes('-')) {
      for (const seg of m[0].split('-')) registerWord(terms, { word: seg, boost: 0.65, isSplitPart: true });
    } else {
      registerWord(terms, { word: m[0], boost: 1.0, isSplitPart: false });
    }
  }
  if (/\b(?:tradu\w*|idiomas?|l[ií]nguas?|translations?|translat\w*|languages?)\b/iu.test(raw)) {
    for (const synonym of ['locales', 'i18n']) registerWord(terms, { word: synonym, boost: 0.9 });
  }
  registerIntentSynonyms(terms, raw);
  return terms;
}

function decodeUtf8Prefix(bytes, byteLimit) {
  for (let end = Math.min(bytes.byteLength, byteLimit); end > 0; end -= 1) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)); } catch { /* retry boundary */ }
  }
  return '';
}

/**
 * @param {string} repositoryRoot
 * @param {any} entry
 * @param {any} [workspaceObservation]
 */
function verifiedTextSource(repositoryRoot, entry, workspaceObservation = null) {
  const obs = workspaceObservation?.sourceBytesByPath?.get(entry.path);
  if (obs !== undefined) {
    if (obs.byteLength !== entry.bytes) throw new Error(`semantic_source_changed:${entry.path}`);
    return obs;
  }
  const abs = resolve(repositoryRoot, entry.path);
  const readRes = readSafeFileBytes(abs, { repositoryRoot, maxBytes: Math.max(1, entry.bytes) });
  if (readRes.status !== 'OK' || readRes.bytes === null) {
    throw new Error(`semantic_source_changed:${entry.path}`);
  }
  const { bytes } = readRes;
  if (bytes.byteLength !== entry.bytes || sha256(bytes) !== entry.digest) {
    throw new Error(`semantic_source_changed:${entry.path}`);
  }
  return bytes;
}

function scoreTokenListMatch(tokens, term, exactScore, prefixScore) {
  let hit = 0;
  for (const token of tokens) {
    const match = normTokensMatch(token, term);
    if (match) hit = Math.max(hit, match === 'exact' ? exactScore : prefixScore);
  }
  return hit;
}

function scoreSymbolAgainstTerm(symCtx, term, meta) {
  if (symCtx.lowName === term || symCtx.morphName === term || meta.literals.has(symCtx.name)) {
    return 12 * meta.boost;
  }
  if (meta.isCodeLit) return 0;
  const hit = Math.max(
    scoreTokenListMatch(symCtx.pParts, term, 3, 1.5),
    scoreTokenListMatch(symCtx.nameParts, term, 6, 3),
  );
  return hit > 0 ? hit * meta.boost : 0;
}

function getCachedPathParts(filePath, pathPartsCache) {
  let pParts = pathPartsCache.get(filePath);
  if (!pParts) {
    pParts = splitIdentifierParts(filePath.replace(/\.[^.]+$/u, '')).map(normalizeMorph);
    pathPartsCache.set(filePath, pParts);
  }
  return pParts;
}

function computeSymbolBaseScore(sym, filePath, entrySet) {
  let sc = sym.docComment?.includes('@deprecated') ? -20 : 0;
  if (isAnyTestHelper(filePath) || filePath.includes('/scripts/')) sc -= 15;
  if (entrySet.has(filePath)) sc += 4;
  if (sym.exported) sc += 3;
  return sc;
}

function scoreSkeletonSymbol(sym, { queryTerms, entrySet, targetPrefixes, pathPartsCache }) {
  const p = sym.path ?? '';
  let sc = computeSymbolBaseScore(sym, p, entrySet);
  const symCtx = {
    name: sym.name,
    lowName: stripDiacritics(sym.name),
    morphName: normalizeMorph(sym.name),
    nameParts: splitIdentifierParts(sym.name).map(normalizeMorph),
    pParts: getCachedPathParts(p, pathPartsCache),
  };
  for (const [term, meta] of queryTerms) {
    sc += scoreSymbolAgainstTerm(symCtx, term, meta);
  }
  if (sc > 0 && targetPrefixes?.size > 0) {
    sc += Math.min(Math.floor(longestPrefixLen(p, targetPrefixes) / 4), 10);
  }
  return sc;
}

/**
 * @param {any} skeleton
 * @param {string} intent
 * @param {{ entrypoints?: string[], maxPromptSymbols?: number, targetPrefixes?: Set<string> }} [options]
 */
export function prioritizeWorkspaceSkeleton(skeleton, intent, { entrypoints = [], maxPromptSymbols = 24, targetPrefixes = new Set() } = {}) {
  if (!skeleton || !Array.isArray(skeleton.symbols)) return skeleton;
  const scoreCtx = {
    queryTerms: [...extractIntentQuery(intent).entries()],
    entrySet: new Set(entrypoints),
    targetPrefixes,
    pathPartsCache: new Map(),
  };
  const sorted = [...skeleton.symbols]
    .map((sym) => ({ sym, score: scoreSkeletonSymbol(sym, scoreCtx) }))
    .sort((a, b) => b.score - a.score || compareCodeUnits(a.sym.path, b.sym.path) || a.sym.startLine - b.sym.startLine || compareCodeUnits(a.sym.name, b.sym.name))
    .slice(0, maxPromptSymbols)
    .map(({ sym }) => sym);
  return {
    schema: skeleton.schema,
    symbolCount: sorted.length,
    symbols: sorted,
    ...(Array.isArray(skeleton.degraded) ? { degraded: skeleton.degraded } : {}),
    ...(Array.isArray(skeleton.adapterImports) ? { adapterImports: skeleton.adapterImports } : {}),
    ...(typeof skeleton.cacheKey === 'string' ? { cacheKey: skeleton.cacheKey } : {}),
  };
}

function recordRootSubdir(rootsBySubdir, root, rel) {
  const parts = rel.split('/').filter(Boolean);
  if (!root || parts.length <= 1) return;
  if (!rootsBySubdir.has(parts[0])) rootsBySubdir.set(parts[0], new Set());
  rootsBySubdir.get(parts[0]).add(root);
}

function indexScopeFiles(textFiles, sourceRoots) {
  const rootsBySubdir = new Map();
  const filesByRel = new Map();
  const filesByRelNoExt = new Map();
  const filesByBase = new Map();
  for (const { path: p } of textFiles) {
    const { root, rel } = splitRootRelativePath(p, sourceRoots);
    if (rel && !filesByRel.has(rel)) filesByRel.set(rel, p);
    const noExt = rel.replace(/\.[^/.]+$/u, '');
    if (!isAnyTestHelper(p)) {
      if (noExt && !filesByRelNoExt.has(noExt)) filesByRelNoExt.set(noExt, p);
      const base = p.split('/').pop();
      if (base) filesByBase.set(base, [...(filesByBase.get(base) ?? []), p]);
    }
    recordRootSubdir(rootsBySubdir, root, rel);
  }
  return { rootsBySubdir, filesByRel, filesByRelNoExt, filesByBase };
}

function collectExplicitMentionedPaths(intent, rootList, { filesByRel, filesByRelNoExt, filesByBase }) {
  const fullRe = new RegExp(`\\b(?:${rootList.map(escapeRegex).join('|')})\\/(?!\\.\\.(?:\\/|$))[^\\s\`'"<>()\\[\\]{}]+`, 'gu');
  const normPaths = new Set((intent.match(fullRe) || []).map((m) => m.replace(/[.,;:!?]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '').trim()).filter(Boolean));
  for (const rawM of intent.match(/(?:^|[\s`'"(])\/?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=$|[\s`'"):,;!?])/gu) || []) {
    const cl = rawM.trim().replace(/^['"`(/]+/u, '').replace(/[.,;:!?)'"`]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '');
    if (!cl || cl.includes('..')) continue;
    const hit = filesByRel.get(cl) ?? filesByRelNoExt.get(cl);
    if (hit) normPaths.add(hit);
  }
  for (const m of intent.matchAll(/\b([A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|bash|html|htm|bats|json|css))\b/gu)) {
    const candidates = filesByBase.get(m[1]);
    if (candidates?.length === 1) normPaths.add(candidates[0]);
  }
  return normPaths;
}


function collectExcludedMentionedPaths(intent, rootList, scopeIndex) {
  const excluded = new Set();
  for (const match of intent.matchAll(excludedClausePattern)) {
    for (const path of collectExplicitMentionedPaths(match[1], rootList, scopeIndex)) excluded.add(path);
  }
  return excluded;
}

function deriveTargetDirPrefix(filePath, root, parts) {
  if (/\.[a-zA-Z0-9]+$/u.test(filePath)) return filePath.slice(0, filePath.lastIndexOf('/') + 1);
  if (!root || parts.length === 0) return '';
  return filePath.endsWith('/') ? filePath : `${filePath}/`;
}

function collectIntentSubdirTargets(intent, rootsBySubdir, targetDirs, targetPrefixes) {
  const addSubdir = (sub) => {
    const roots = rootsBySubdir.get(sub);
    if (!roots || discoveryStopwords.has(sub)) return;
    targetDirs.add(sub);
    for (const r of roots) targetPrefixes.add(`${r}/${sub}/`);
  };
  for (const w of stripDiacritics(intent).split(/[^a-z0-9_$-]+/i).filter((x) => x.length >= 3)) {
    addSubdir(w);
  }
}

function applyMentionedPathsToScope(normPaths, { sourceRoots, rootBareSet, targetDirs, targetPrefixes }) {
  for (const p of normPaths) {
    const { root, rel } = splitRootRelativePath(p, sourceRoots);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length > 1) targetDirs.add(parts[0]);
    const dirPfx = deriveTargetDirPrefix(p, root, parts);
    if (dirPfx && !rootBareSet.has(dirPfx)) targetPrefixes.add(dirPfx);
  }
}

/**
 * @param {any[]} textFiles
 * @param {string} intent
 * @param {any} [contextData]
 * @param {string[]} [sourceRoots]
 */
export function resolveDiscoveryScope(textFiles, intent, contextData = null, sourceRoots = ['src', 'app', 'lib']) {
  if (contextData?.targetDirs && contextData?.targetPrefixes && contextData?.explicitFilePaths) {
    return { targetDirs: new Set(contextData.targetDirs), targetPrefixes: new Set(contextData.targetPrefixes), explicitFilePaths: contextData.explicitFilePaths, excludedFilePaths: contextData.excludedFilePaths ?? [] };
  }
  const targetDirs = new Set();
  const targetPrefixes = new Set();
  if (!intent) return { targetDirs, targetPrefixes, explicitFilePaths: [], excludedFilePaths: [] };

  const scopeIndex = indexScopeFiles(textFiles, sourceRoots);
  const rootList = [...new Set([...sourceRoots, 'src', 'app', 'lib', 'test', 'tests'])];
  const rootBareSet = new Set(rootList.flatMap((r) => [r, `${r}/`]));
  const excludedPaths = collectExcludedMentionedPaths(intent, rootList, scopeIndex);
  const normPaths = new Set([...collectExplicitMentionedPaths(intent, rootList, scopeIndex)].filter((p) => !excludedPaths.has(p)));

  if (normPaths.size > 4) normPaths.clear();
  applyMentionedPathsToScope(normPaths, { sourceRoots, rootBareSet, targetDirs, targetPrefixes });
  collectIntentSubdirTargets(stripDeclaredExclusionClauses(intent), scopeIndex.rootsBySubdir, targetDirs, targetPrefixes);
  return { targetDirs, targetPrefixes, explicitFilePaths: [...normPaths].filter((p) => !rootBareSet.has(p)), excludedFilePaths: [...excludedPaths] };
}

function isPureBarrelFacade(syms, fileText) {
  const fns = syms.filter((s) => s.kind === 'FUNCTION' || s.kind === 'CLASS').length;
  const reexports = syms.filter((s) => s.signature.startsWith('export {') && s.signature.includes(' from ')).length
    + ((fileText.match(/^\s*export\s+\*\s+from\b/gmu) ?? []).length);
  return (reexports >= 2 && fns <= 1) || (reexports >= 1 && fns === 0);
}

export function pythonImportBases(from, spec) {
  if (spec.startsWith('.')) {
    const dotMatch = spec.match(/^(\.+)(.*)$/u);
    if (!dotMatch) return [];
    let baseDir = dirname(from);
    for (let i = 1; i < dotMatch[1].length; i += 1) baseDir = dirname(baseDir);
    const modRel = dotMatch[2].replaceAll('.', '/');
    return [modRel ? posix.normalize(posix.join(baseDir, modRel)) : baseDir];
  }
  const modRel = spec.replaceAll('.', '/');
  const slashIdx = from.indexOf('/');
  const rootPrefix = slashIdx > 0 ? from.slice(0, slashIdx) : '';
  return rootPrefix ? [modRel, posix.normalize(posix.join(rootPrefix, modRel))] : [modRel];
}

function resolvePythonModuleImport(from, spec, observedSet) {
  const candidates = pythonImportBases(from, spec)
    .flatMap((base) => [`${base}.py`, `${base}.pyi`, `${base}/__init__.py`]);
  return candidates.find((c) => observedSet.has(c)) ?? null;
}

function resolveLocalImportPath(from, spec, observedSet) {
  if (/\.(?:py|pyi)$/iu.test(from)) {
    return resolvePythonModuleImport(from, spec, observedSet);
  }
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(dirname(from), spec)).replace(/\.(?:js|mjs|cjs|ts|tsx)$/u, '');
  return [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`].find((c) => observedSet.has(c)) ?? null;
}

// Grafo direto 1-hop via AST (sem parser regex de barrels): calcula inDegree e identifica fachadas puras de re-export.
function buildImportGraph(prodFiles, textByPath, symbolsByPath, astOptions = {}) {
  const observedSet = new Set(prodFiles.map((f) => f.path));
  const importsByFile = new Map();
  const importedByFile = new Map();
  const inDegree = new Map();
  const isBarrelFacade = new Map();

  for (const { path: p } of prodFiles) {
    const fileText = textByPath.get(p);
    if (isPureBarrelFacade(symbolsByPath.get(p) ?? [], fileText)) isBarrelFacade.set(p, true);

    const resolved = [];
    const seen = new Set();
    for (const imp of extractAstImports(p, fileText, astOptions)) {
      const target = resolveLocalImportPath(p, imp.specifier, observedSet);
      if (!target || target === p) continue;
      resolved.push({ target, names: imp.names });
      importedByFile.set(target, [...(importedByFile.get(target) ?? []), { caller: p, names: imp.names }]);
      if (!seen.has(target)) { seen.add(target); inDegree.set(target, (inDegree.get(target) ?? 0) + 1); }
    }
    importsByFile.set(p, resolved);
  }
  return { importsByFile, importedByFile, inDegree, isBarrelFacade };
}

function buildCodeLiteralRegexes(queryTerms) {
  const codeLitRe = new Map();
  for (const [t, meta] of queryTerms) {
    const lits = meta.isCodeLit ? [...meta.literals].filter(Boolean) : [];
    if (lits.length > 0) codeLitRe.set(t, new RegExp(`(?<![A-Za-z0-9])(?:${lits.map(escapeRegex).join('|')})(?![A-Za-z0-9])`, 'iu'));
  }
  return codeLitRe;
}

function buildCommentTokenLines(commentLines) {
  const commentTokLines = new Map();
  for (let i = 0; i < commentLines.length; i += 1) {
    for (const part of splitIdentifierParts(commentLines[i] ?? '')) {
      const norm = normalizeMorph(part);
      if (!commentTokLines.has(norm)) commentTokLines.set(norm, new Set());
      commentTokLines.get(norm).add(i + 1);
    }
  }
  return commentTokLines;
}

function buildFileBodyIndex(cleanLines, commentLines = []) {
  const bodyLines = [];
  const bodyTokLines = new Map();
  let inImport = false;
  for (let i = 0; i < cleanLines.length; i += 1) {
    const cl = cleanLines[i];
    const endsImport = cl.includes(';') || /from\s+['"]/u.test(cl);
    if (!inImport && /^\s*import\b/u.test(cl)) { inImport = !endsImport; continue; }
    if (inImport) { if (endsImport) inImport = false; continue; }
    bodyLines.push({ ln: i + 1, text: cl });
    for (const part of splitIdentifierParts(cl)) {
      const norm = normalizeMorph(part);
      if (!bodyTokLines.has(norm)) bodyTokLines.set(norm, new Set());
      bodyTokLines.get(norm).add(i + 1);
    }
  }
  const commentTokLines = buildCommentTokenLines(commentLines);
  return {
    bodyLines,
    bodyTokLines,
    bodyTokList: [...bodyTokLines.keys()],
    bodyText: bodyLines.map((b) => b.text).join('\n'),
    commentTokLines,
    commentTokList: [...commentTokLines.keys()],
  };
}

function symbolPartialMatchScore(isPublic, matchKind) {
  if (isPublic) return matchKind === 'exact' ? 3.8 : 2.0;
  return matchKind === 'exact' ? 2.2 : 1.2;
}

function matchPathTokens({ baseToks, dirToks, term, boost, isDataFile = false }) {
  let best = 0;
  let isDef = false;
  for (const bt of baseToks) {
    const m = normTokensMatch(bt, term);
    if (m) { best = Math.max(best, (m === 'exact' ? 5.6 : 3.0) * boost); }
    // Só o token exato do nome conta como definição. Match parcial
    // (compacto ~ compact) pontua, mas não escolhe o primeiro arquivo.
    if (m === 'exact') isDef = true;
  }
  for (const dt of dirToks) {
    const m = normTokensMatch(dt, term);
    // Arquivo de dados sob a pasta que a demanda nomeia (locales/pt.json) e a definicao.
    let dirScore = 1.1;
    if (m === 'exact') dirScore = isDataFile ? 5.6 : 2.0;
    if (m) best = Math.max(best, dirScore * boost);
    if (isDataFile && m === 'exact') isDef = true;
  }
  return { best, isDef };
}

function matchSingleSymbol(sym, sToks, term, meta) {
  const isPublic = sym.exported !== false;
  if (stripDiacritics(sym.name) === term || normalizeMorph(sym.name) === term || meta.literals.has(sym.name)) {
    return { score: (isPublic ? 6.0 : 2.6) * meta.boost, isDef: isPublic };
  }
  if (meta.isCodeLit) return null;
  for (const st of sToks) {
    const m = normTokensMatch(st, term);
    if (m) {
      return { score: symbolPartialMatchScore(isPublic, m) * meta.boost, isDef: m === 'exact' && (isPublic || sym.kind === 'FUNCTION' || sym.kind === 'CLASS') };
    }
  }
  return null;
}

function matchBodyTokens(bodyIndex, codeLitRe, term, meta) {
  const hitLines = new Set();
  if (meta.isCodeLit) {
    const re = codeLitRe.get(term);
    if (!re?.test(bodyIndex.bodyText)) return { best: 0, isDef: false, hitLines };
    const special = [...meta.literals].some((l) => /[-_]|[345]\d{2}/u.test(l));
    for (const { ln, text: lt } of bodyIndex.bodyLines) {
      if (re.test(lt)) hitLines.add(ln);
    }
    return { best: (special ? 3.8 : 2.0) * meta.boost, isDef: special, hitLines };
  }
  const srcKeys = bodyIndex.bodyTokLines.has(term) ? [term] : bodyIndex.bodyTokList.filter((bt) => normTokensMatch(bt, term));
  for (const k of srcKeys) {
    for (const ln of bodyIndex.bodyTokLines.get(k)) hitLines.add(ln);
  }
  return { best: srcKeys.length > 0 ? 1.5 * meta.boost : 0, isDef: false, hitLines };
}

function matchCommentTokens(bodyIndex, term, meta) {
  const hitLines = new Set();
  if (meta.isCodeLit) return { best: 0, hitLines };
  const srcKeys = bodyIndex.commentTokLines.has(term)
    ? [term]
    : bodyIndex.commentTokList.filter((bt) => normTokensMatch(bt, term));
  for (const k of srcKeys) {
    for (const ln of bodyIndex.commentTokLines.get(k)) hitLines.add(ln);
  }
  return { best: srcKeys.length > 0 ? 1.1 * meta.boost : 0, hitLines };
}

function matchFileAgainstTerm(fileIdx, codeLitRe, term, meta) {
  let best = 0;
  let isDef = false;
  const hitLines = new Set();
  const hitSpans = [];

  if (!meta.isCodeLit) {
    const pathMatch = matchPathTokens({ baseToks: fileIdx.baseToks, dirToks: fileIdx.dirToks, term, boost: meta.boost, isDataFile: fileIdx.isDataFile });
    best = Math.max(best, pathMatch.best);
    if (pathMatch.isDef) isDef = true;
  }
  for (const s of fileIdx.syms) {
    const symMatch = matchSingleSymbol(s, fileIdx.symToks.get(s), term, meta);
    if (!symMatch) continue;
    best = Math.max(best, symMatch.score);
    if (symMatch.isDef) isDef = true;
    hitLines.add(s.startLine);
    hitSpans.push([s.startLine, s.endLine ?? s.startLine]);
  }
  const bodyMatch = matchBodyTokens(fileIdx.bodyIndex, codeLitRe, term, meta);
  best = Math.max(best, bodyMatch.best);
  if (bodyMatch.isDef) isDef = true;
  for (const ln of bodyMatch.hitLines) hitLines.add(ln);
  const commentMatch = matchCommentTokens(fileIdx.bodyIndex, term, meta);
  best = Math.max(best, commentMatch.best);
  for (const ln of commentMatch.hitLines) hitLines.add(ln);

  return best > 0 ? { channelScore: best, hitLines, hitSpans, isDef } : null;
}

function indexFileHits({ prodFiles, cleanLinesByPath, commentLinesByPath = new Map(), symbolsByPath, queryTerms, explicitSet }) {
  const codeLitRe = buildCodeLiteralRegexes(queryTerms);
  const fileHits = new Map();
  const dfByTerm = new Map(queryTerms.map(([t]) => [t, 0]));

  for (const { path: p } of prodFiles) {
    const syms = symbolsByPath.get(p) ?? [];
    const noExt = p.replace(/\.[^.]+$/u, '');
    const slash = noExt.lastIndexOf('/');
    const fileIdx = {
      syms,
      bodyIndex: buildFileBodyIndex(cleanLinesByPath.get(p), commentLinesByPath.get(p)),
      baseToks: splitIdentifierParts(slash >= 0 ? noExt.slice(slash + 1) : noExt).map(normalizeMorph),
      dirToks: slash >= 0 ? splitIdentifierParts(noExt.slice(0, slash)).map(normalizeMorph) : [],
      symToks: new Map(syms.map((s) => [s, splitIdentifierParts(s.name).map(normalizeMorph)])),
      isDataFile: dataFilePattern.test(p),
    };
    const matched = new Map();
    for (const [term, meta] of queryTerms) {
      const termMatch = matchFileAgainstTerm(fileIdx, codeLitRe, term, meta);
      if (termMatch) {
        matched.set(term, termMatch);
        dfByTerm.set(term, dfByTerm.get(term) + 1);
      }
    }
    if (matched.size > 0 || explicitSet.has(p)) fileHits.set(p, matched);
  }
  return { fileHits, dfByTerm };
}

function computeWindowLineWeights(lineCount, matched, idfByTerm) {
  const weights = new Float64Array(lineCount + 1);
  for (const [term, info] of matched.entries()) {
    const w = Math.min(info.channelScore, 5.0) * Math.pow(idfByTerm.get(term) ?? 1.5, 1.3);
    for (const ln of info.hitLines) {
      if (ln >= 1 && ln <= lineCount) weights[ln] = (weights[ln] ?? 0) + w;
    }
    for (const [s0, s1] of info.hitSpans) {
      if (s1 - s0 > 80) continue;
      for (let ln = Math.max(1, s0); ln <= Math.min(lineCount, s1); ln += 1) {
        weights[ln] = (weights[ln] ?? 0) + w * 0.35;
      }
    }
  }
  return weights;
}

function findPeakWindowCenter(weights, lineCount) {
  const pref = new Float64Array(lineCount + 1);
  for (let i = 1; i <= lineCount; i += 1) pref[i] = (pref[i - 1] ?? 0) + (weights[i] ?? 0);
  let bestStart = 1;
  let bestEnd = 1;
  let bestVal = 0;
  for (let i = 1; i <= lineCount; i += 1) {
    const val = (pref[Math.min(lineCount, i + 24)] ?? 0) - (pref[Math.max(1, i - 24) - 1] ?? 0);
    if (val > bestVal + 1e-6) { bestVal = val; bestStart = i; bestEnd = i; }
    else if (bestVal > 0 && Math.abs(val - bestVal) <= 1e-6 && i === bestEnd + 1) bestEnd = i;
  }
  return bestVal > 0 ? Math.round((bestStart + bestEnd) / 2) : 1;
}

function expandWindowAroundCenter(lines, center, limit) {
  let s = center - 1;
  let e = center;
  while (s > 0 || e < lines.length) {
    const ns = s > 0 ? s - 1 : s;
    const ne = e < lines.length ? e + 1 : e;
    if (Buffer.byteLength(lines.slice(ns, ne).join('\n'), 'utf8') > limit) break;
    s = ns;
    e = ne;
  }
  return { s, e };
}

// Extrator O(L) via prefix-sum (janela única centrada no maior pico AST/léxico), usado só em mega-arquivos.
function extractFileWindows({ filePath, lines, limit, totalBytes, matched, idfByTerm }) {
  const weights = computeWindowLineWeights(lines.length, matched, idfByTerm);
  const center = findPeakWindowCenter(weights, lines.length);
  const { s, e } = expandWindowAroundCenter(lines, center, limit);
  let content = lines.slice(s, e).join('\n');
  let chunkBytes = Buffer.byteLength(content, 'utf8');
  if (chunkBytes > limit) {
    content = decodeUtf8Prefix(Buffer.from(content, 'utf8'), limit);
    chunkBytes = Buffer.byteLength(content, 'utf8');
  }
  return chunkBytes > 0 ? [{ path: filePath, content, startLine: s + 1, endLine: s + content.split('\n').length, truncated: chunkBytes < totalBytes, selection: 'LEXICAL_WINDOW', consumedBytes: chunkBytes }] : [];
}

function computeDesiredFileBudget(bytes, isPrimary) {
  const cap = isPrimary ? fullFileCapPrimary : fullFileCapSecondary;
  if (bytes <= cap) return bytes;
  return isPrimary ? megaWindowCapPrimary : megaWindowCapSecondary;
}

// Alocação Full-File-First para 1–3 alvos: protege Pick #1 integral e distribui sobra proporcionalmente.
function allocateFileBudgets(chosenPaths, bytesByPath, explicitSet, probePath = null) {
  const wants = chosenPaths.map((p, idx) => {
    const bytes = bytesByPath.get(p).byteLength;
    const isPrimary = idx === 0 || explicitSet.has(p);
    return p === probePath ? Math.min(bytes, 2_048) : computeDesiredFileBudget(bytes, isPrimary);
  });
  const budget = new Map();
  let rem = sourceEvidenceByteLimit;
  for (const [idx, p] of chosenPaths.entries()) {
    const reserve = idx === 0 ? Math.min(1_024, wants[1] ?? 0) : 0;
    const allocated = Math.min(wants[idx], Math.max(0, rem - reserve));
    budget.set(p, allocated);
    rem -= allocated;
  }
  return budget;
}

function collectCoveredTermKeys(chosenPaths, fileHits) {
  const coveredKeys = new Set();
  for (const p of chosenPaths) {
    for (const k of fileHits.get(p)?.keys() ?? []) coveredKeys.add(k);
  }
  return coveredKeys;
}

function classifyIntentTermCoverage(rawTerm, seenLabels, coveredKeys, dfByTerm) {
  const low = stripDiacritics(rawTerm);
  if (discoveryStopwords.has(low) || seenLabels.has(low)) return null;
  if (low.length < 4 && !shortCodeTerms.has(low)) return null;
  seenLabels.add(low);
  const keys = [low, normalizeMorph(low)];
  if (keys.some((k) => coveredKeys.has(k))) return { covered: true, label: low, df: 0 };
  const df = keys.reduce((max, k) => Math.max(max, dfByTerm.get(k) ?? 0), 0);
  return { covered: false, label: low, df };
}

function computePartialCoverage({ intent, chosenPaths, fileHits, dfByTerm }) {
  const coveredKeys = collectCoveredTermKeys(chosenPaths, fileHits);
  const seenLabels = new Set();
  let coveredCount = 0;
  const uncovered = [];
  const cleanIntent = stripDeclaredExclusionClauses(intent);
  for (const m of cleanIntent.matchAll(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9_]{2,}/gu)) {
    const item = classifyIntentTermCoverage(m[0], seenLabels, coveredKeys, dfByTerm);
    if (!item) continue;
    if (item.covered) coveredCount += 1;
    else uncovered.push({ label: item.label, df: item.df });
  }
  const total = coveredCount + uncovered.length;
  const partialCoverage = total >= 4 && uncovered.length >= 3 && (coveredCount / total) < 0.35;
  const uncoveredTerms = uncovered
    .sort((a, b) => Number(b.df > 0) - Number(a.df > 0) || b.label.length - a.label.length || compareCodeUnits(a.label, b.label))
    .slice(0, 8)
    .map((u) => u.label);
  return { partialCoverage, uncoveredTerms };
}

function loadCandidateSourceFiles({ repositoryRoot, textFiles, workspaceObservation, strictFlagMode, smallWorkspace, explicitSet, intent }) {
  const mentionsTests = /\b(?:test|tests|teste|testes|spec|vitest|property|bats)\b/iu.test(intent);
  const mentionsAssets = assetIntentPattern.test(intent);
  const dec = new TextDecoder('utf-8', { fatal: false });
  const bytesByPath = new Map();
  const textByPath = new Map();
  const cleanLinesByPath = new Map();
  const commentLinesByPath = new Map();
  const prodFiles = [];
  for (const f of textFiles) {
    if (/(?:^|\/)discovery_lexicon\.mjs$/u.test(f.path)) continue;
    if (strictFlagMode && !explicitSet.has(f.path)) continue;
    if (!smallWorkspace && !explicitSet.has(f.path)) {
      if (!mentionsTests && isAnyTestHelper(f.path)) continue;
      if (!mentionsAssets && !codeFilePattern.test(f.path)) continue;
    }
    const raw = verifiedTextSource(repositoryRoot, f, workspaceObservation);
    const txt = dec.decode(raw);
    bytesByPath.set(f.path, raw);
    textByPath.set(f.path, txt);
    const cleanLines = stripJsCommentsPreserveLines(txt).split('\n');
    cleanLinesByPath.set(f.path, cleanLines);
    commentLinesByPath.set(f.path, txt.split('\n').map((line, i) => (cleanLines[i]?.trim() ? '' : line)));
    prodFiles.push(f);
  }
  return { bytesByPath, textByPath, cleanLinesByPath, commentLinesByPath, prodFiles };
}

function boostRareCodeLiterals(queryTerms, dfByTerm, fileHits) {
  for (const [term, meta] of queryTerms) {
    if (!meta.isCodeLit || (dfByTerm.get(term) ?? 0) > 2) continue;
    for (const m of fileHits.values()) {
      const info = m.get(term);
      if (info) { info.channelScore = Math.max(info.channelScore, 4.8 * meta.boost); info.isDef = true; }
    }
  }
}

function selectSmallWorkspacePaths({ textFiles, fileHits, entrypoints, strictFlagMode, flagExplicitPaths, explicitSet, targetDirs, targetPrefixes, sourceRoots }) {
  if (strictFlagMode) return flagExplicitPaths;
  if (textFiles.length <= 1) return textFiles.map((f) => f.path);
  const dirOfPath = (fp) => {
    const p = splitRootRelativePath(fp, sourceRoots).rel.split('/').filter(Boolean);
    return p.length > 1 ? p[0] : '';
  };
  const hasScope = explicitSet.size > 0 || targetDirs.size > 0 || targetPrefixes.size > 0;
  const strong = [...fileHits.entries()]
    .filter(([p, m]) => !isEntrypointPath(p) && [...m.values()].some((i) => (i.isDef || i.channelScore >= 2.5) && i.channelScore >= 2.0))
    .map(([p]) => p);
  const base = entrypoints.length > 0 ? entrypoints : [textFiles[0].path];
  if (!hasScope && strong.length === 0) return base;
  const scoped = hasScope
    ? textFiles.map((f) => f.path).filter((p) => targetDirs.has(dirOfPath(p)) || [...targetPrefixes].some((pref) => p.startsWith(pref)))
    : [];
  return [...new Set([...base, ...explicitSet, ...scoped, ...strong])];
}

function buildSmallWorkspaceEvidence(params) {
  const selectedPaths = selectSmallWorkspacePaths(params).filter((path) => !params.excludedSet?.has(path));
  if (params.contextData && typeof params.contextData === 'object') {
    if (params.strictFlagMode) params.contextData.hasStrongMatch = true;
    params.contextData.lexicalSilence = false;
    if (Array.isArray(params.contextData.candidateDetailsOut)) {
      params.contextData.candidateDetailsOut.push(...selectedPaths.map((path) => ({
        path,
        role: 'selected',
        score: null,
        anchors: [...(params.fileHits.get(path)?.keys() ?? [])],
      })));
    }
  }
  const evidence = [];
  let rem = sourceEvidenceByteLimit;
  for (const p of selectedPaths) {
    const buf = rem > 0 ? params.bytesByPath.get(p) : null;
    if (!buf) continue;
    const content = decodeUtf8Prefix(buf, Math.min(buf.byteLength, rem));
    const consumed = Buffer.byteLength(content, 'utf8');
    rem -= consumed;
    evidence.push({ path: p, content, startLine: 1, endLine: content.split('\n').length, truncated: consumed < buf.byteLength, selection: 'FULL_SOURCE' });
  }
  return evidence;
}

function isLowQualityPath(filePath, { isBarrelFacade, mentionsAssets }) {
  if (mentionsAssets && dataFilePattern.test(filePath)) return false;
  return isAnyTestHelper(filePath) || !codeFilePattern.test(filePath) || isBarrelFacade.get(filePath) || isEntrypointPath(filePath);
}

function computeFileQualityFactor(filePath, { explicitSet, symbolsByPath, isBarrelFacade, inDegree, hubThreshold, mentionsAssets = false }) {
  if (explicitSet.has(filePath)) return 1.0;
  if (mentionsAssets && dataFilePattern.test(filePath)) return 0.65;
  if (isLowQualityPath(filePath, { isBarrelFacade, mentionsAssets })) return 0.25;
  if ((inDegree.get(filePath) ?? 0) >= hubThreshold) return 0.40;
  const hasFn = (symbolsByPath.get(filePath) ?? []).some((s) => s.kind === 'FUNCTION' || s.kind === 'CLASS');
  if (hasFn) return 1.0;
  return markupStylePattern.test(filePath) ? 0.65 : 0.20;
}

function isEligibleNeighbor(filePath, ctx) {
  return !ctx.chosenSet.has(filePath) && !isEntrypointPath(filePath) && !ctx.isBarrelFacade.get(filePath) && !isAnyTestHelper(filePath);
}

function propagateImportedTargets(filePath, ctx) {
  for (const { target, names } of ctx.importsByFile.get(filePath) ?? []) {
    const deg = ctx.inDegree.get(target) ?? 0;
    if (deg >= ctx.hubThreshold || !isEligibleNeighbor(target, ctx)) continue;
    if (names.some(ctx.isSpecHit)) ctx.collabMult.set(target, 1.45);
    const targetBytes = ctx.bytesByPath.get(target)?.byteLength ?? Infinity;
    if (deg === 1 && targetBytes <= 2_500 && ctx.qualityFactor(target) >= 0.9) {
      ctx.exclusiveSubs.add(target);
    }
  }
}

function propagateCallingFiles(filePath, ctx) {
  if ((ctx.inDegree.get(filePath) ?? 0) > 3 || isEntrypointPath(filePath) || ctx.isBarrelFacade.get(filePath)) return;
  for (const { caller, names } of ctx.importedByFile.get(filePath) ?? []) {
    if (isEligibleNeighbor(caller, ctx) && names.some(ctx.isSpecHit)) {
      ctx.collabMult.set(caller, Math.max(ctx.collabMult.get(caller) ?? 1, 1.35));
    }
  }
}

function propagatePickNeighbors(filePath, ctx) {
  propagateImportedTargets(filePath, ctx);
  propagateCallingFiles(filePath, ctx);
}

// Arquivo grande casa mais termos por acaso: normalização logarítmica
// suave (estilo BM25) acima da janela de evidência, sem punir o alvo
// legítimo grande a ponto de ele sumir do ranking.
function lengthFactor(bytes) {
  if (!bytes || bytes <= sourceEvidenceByteLimit) return 1;
  return 1 / (1 + 0.25 * Math.log2(bytes / sourceEvidenceByteLimit));
}

function evaluateLargeCandidate(filePath, ctx) {
  const matched = ctx.fileHits.get(filePath);
  const mult = ctx.collabMult.get(filePath) ?? 1;
  if (!matched || matched.size === 0) return { score: 0, hasSpecificDef: false, isCollab: false };
  let rel = 0;
  let hasSpecificDef = false;
  for (const [t, { channelScore, isDef }] of matched.entries()) {
    rel += channelScore * (ctx.idfByTerm.get(t) ?? 0);
    if (isDef && ctx.isSpec(t) && !ctx.terms.get(t)?.isSplitPart) hasSpecificDef = true;
  }
  const score = rel * ctx.qualityFactor(filePath) * mult
    * lengthFactor(ctx.bytesByPath.get(filePath)?.byteLength ?? 0);
  return { score, hasSpecificDef, isCollab: mult > 1 };
}

function isBetterCandidate(score, filePath, best) {
  if (score > best.score) return true;
  return score === best.score && Boolean(best.path) && compareCodeUnits(filePath, best.path) < 0;
}

function findBestNextCandidate(ctx, topScore) {
  const hasFirst = ctx.chosenPaths.length > 0;
  const minScore = topScore > 0 ? Math.max(5.0, topScore * 0.55) : 0;
  let best = { path: null, score: 0, hasSpecificDef: false };
  for (const f of ctx.prodFiles) {
    if (ctx.chosenSet.has(f.path) || ctx.isBarrelFacade.get(f.path)) continue;
    const c = evaluateLargeCandidate(f.path, ctx);
    if (!c.hasSpecificDef && !(hasFirst && c.isCollab)) continue;
    if (c.score < minScore) continue;
    if (isBetterCandidate(c.score, f.path, best)) {
      best = { path: f.path, score: c.score, hasSpecificDef: c.hasSpecificDef };
    }
  }
  return best;
}

function registerEvidenceProbe(ctx, registerPick) {
  let probe = { path: null, score: 0 };
  for (const f of ctx.prodFiles) {
    if (ctx.isBarrelFacade.get(f.path) || (ctx.fileHits.get(f.path)?.size ?? 0) < 4) continue;
    const evaluation = evaluateLargeCandidate(f.path, ctx);
    if (evaluation.score >= 6 && isBetterCandidate(evaluation.score, f.path, probe)) {
      probe = { path: f.path, score: evaluation.score };
    }
  }
  if (probe.path) {
    ctx.probePath = probe.path;
    if (ctx.contextData) ctx.contextData.evidenceProbe = true;
    registerPick(probe.path, false);
  }
}

function selectLargeWorkspacePaths(ctx) {
  const registerPick = (p, propagate = true) => {
    ctx.chosenPaths.push(p);
    ctx.chosenSet.add(p);
    if (propagate) propagatePickNeighbors(p, ctx);
  };
  const maxExplicit = ctx.strictFlagMode
    ? ctx.flagExplicitPaths.length
    : Math.max(maxLargeWorkspaceFiles, Math.min(ctx.explicitSet.size, 4));
  for (const p of [...ctx.explicitSet].sort(compareCodeUnits).slice(0, maxExplicit)) {
    registerPick(p, !ctx.strictFlagMode);
  }
  let topScore = 0;
  let hasStrongMatch = ctx.explicitSet.size > 0;
  if (ctx.strictFlagMode) return hasStrongMatch;

  while (ctx.chosenPaths.length < maxLargeWorkspaceFiles) {
    const best = findBestNextCandidate(ctx, topScore);
    if (!best.path || best.score < (ctx.chosenPaths.length === 0 ? 3.5 : 4.5)) break;
    if (topScore === 0) topScore = best.score;
    if (best.hasSpecificDef) hasStrongMatch = true;
    registerPick(best.path, ctx.chosenPaths.length === 0);
  }
  if (ctx.chosenPaths.length === 0) registerEvidenceProbe(ctx, registerPick);
  // Sub-módulo exclusivo minúsculo (<= 2.5 KB, inDegree === 1) em 1 salto do alvo principal
  const tinyHelper = [...ctx.exclusiveSubs].filter((t) => !ctx.chosenSet.has(t)).sort(compareCodeUnits)[0];
  if (tinyHelper) registerPick(tinyHelper, false);
  return hasStrongMatch;
}

function updateLargeDiscoveryContext(ctx, hasStrongMatch) {
  const { contextData } = ctx;
  if (!contextData || typeof contextData !== 'object') return;
  contextData.hasStrongMatch = hasStrongMatch;
  contextData.lexicalSilence = ctx.chosenPaths.length === 0;
  if (!ctx.strictFlagMode && ctx.explicitSet.size === 0 && ctx.chosenPaths.length > 0) {
    const { partialCoverage, uncoveredTerms } = computePartialCoverage({
      intent: ctx.intent,
      chosenPaths: ctx.chosenPaths,
      fileHits: ctx.fileHits,
      dfByTerm: ctx.dfByTerm,
    });
    contextData.partialCoverage = partialCoverage;
    contextData.uncoveredTerms = uncoveredTerms;
  } else {
    contextData.partialCoverage = false;
    contextData.uncoveredTerms = [];
  }
}

function sliceChosenEvidence({ chosenPaths, budgetByPath, bytesByPath, textByPath, fileHits, idfByTerm }) {
  const evidence = [];
  let rem = sourceEvidenceByteLimit;
  for (const p of chosenPaths) {
    const limit = Math.min(budgetByPath.get(p) ?? 4_096, rem);
    if (limit <= 0) break;
    const bytes = bytesByPath.get(p).byteLength;
    const text = textByPath.get(p);
    const matched = fileHits.get(p);
    if (bytes <= limit || !matched || matched.size === 0) {
      const content = bytes <= limit ? text : decodeUtf8Prefix(bytesByPath.get(p), limit);
      const consumed = Buffer.byteLength(content, 'utf8');
      rem -= consumed;
      evidence.push({ path: p, content, startLine: 1, endLine: content.split('\n').length, truncated: consumed < bytes, selection: consumed < bytes ? 'FILE_PREFIX' : 'FULL_FILE' });
      continue;
    }
    for (const w of extractFileWindows({ filePath: p, lines: text.split('\n'), limit, totalBytes: bytes, matched, idfByTerm })) {
      rem -= w.consumedBytes;
      evidence.push({ path: w.path, content: w.content, startLine: w.startLine, endLine: w.endLine, truncated: w.truncated, selection: w.selection });
    }
  }
  return evidence;
}

function hasProdSymbol(symbols) {
  return symbols.some((s) => s.path && !isProductTestPath(s.path));
}

function shouldSkipSymbol(sym, excludeIncompleteAndTestPaths, hasProdSymbols) {
  if (!excludeIncompleteAndTestPaths) return false;
  if (!sym.path || !sym.name) return true;
  return hasProdSymbols && isProductTestPath(sym.path);
}

export function buildSymbolsByPath(input, { excludeIncompleteAndTestPaths = false } = {}) {
  const symbols = Array.isArray(input) ? input : input?.symbols ?? [];
  const hasProdSymbols = excludeIncompleteAndTestPaths && hasProdSymbol(symbols);
  const symbolsByPath = new Map();
  for (const sym of symbols) {
    if (shouldSkipSymbol(sym, excludeIncompleteAndTestPaths, hasProdSymbols)) continue;
    symbolsByPath.set(sym.path, [...(symbolsByPath.get(sym.path) ?? []), sym]);
  }
  return symbolsByPath;
}

export function resolveDiscoverySourceRoots(discovery) {
  if (discovery.sourceRoots) return discovery.sourceRoots;
  return discovery.sourceRoot ? discovery.sourceRoot.split(',') : ['src'];
}

function candidateDetail(ctx, path, role, evaluation = evaluateLargeCandidate(path, ctx)) {
  return {
    path,
    role,
    score: evaluation.score,
    anchors: [...(ctx.fileHits.get(path)?.keys() ?? [])],
  };
}

function appendRankedCandidates(ctx) {
  const rankedEvaluations = ctx.prodFiles
    .filter((f) => !ctx.chosenSet.has(f.path))
    .map((f) => ({ path: f.path, evaluation: evaluateLargeCandidate(f.path, ctx) }))
    .filter((x) => x.evaluation.score >= 6)
    .sort((a, b) => b.evaluation.score - a.evaluation.score || compareCodeUnits(a.path, b.path))
    .slice(0, 6);

  if (!ctx.strictFlagMode && Array.isArray(ctx.contextData?.rankedCandidatesOut)) {
    ctx.contextData.rankedCandidatesOut.push(...rankedEvaluations.map((x) => x.path));
  }
  if (Array.isArray(ctx.contextData?.candidateDetailsOut)) {
    ctx.contextData.candidateDetailsOut.push(
      ...ctx.chosenPaths.map((path) => candidateDetail(ctx, path, 'selected')),
      ...rankedEvaluations.map(({ path, evaluation }) => candidateDetail(
        ctx,
        path,
        ctx.chosenPaths.length === 0 ? 'considered' : 'next',
        evaluation,
      )),
    );
  }
}

function buildLargeWorkspaceContext({
  intent, prodFiles, bytesByPath, textByPath, symbolsByPath, fileHits, dfByTerm,
  terms, queryTerms, explicitSet, flagExplicitPaths, strictFlagMode, contextData, astOptions,
}) {
  const graph = buildImportGraph(prodFiles, textByPath, symbolsByPath, astOptions);
  const N = Math.max(prodFiles.length, 1);
  const hubThreshold = Math.max(16, Math.floor(N * 0.22));
  const idfByTerm = new Map(queryTerms.map(([t]) => [t, Math.log((N + 1) / ((dfByTerm.get(t) || 1) + 1)) + 0.5]));
  const isSpec = (t) => (dfByTerm.get(t) ?? N) <= Math.max(6, N * 0.28);
  const isSpecHit = (name) => splitIdentifierParts(name).some((pt) => queryTerms.some(([t, meta]) => !meta.isSplitPart && isSpec(t) && tokensMatch(pt, t)));

  return {
    ...graph,
    intent,
    prodFiles,
    bytesByPath,
    fileHits,
    dfByTerm,
    idfByTerm,
    terms,
    hubThreshold,
    explicitSet,
    flagExplicitPaths,
    strictFlagMode,
    contextData,
    isSpec,
    isSpecHit,
    qualityFactor: (p) => computeFileQualityFactor(p, { explicitSet, symbolsByPath, isBarrelFacade: graph.isBarrelFacade, inDegree: graph.inDegree, hubThreshold, mentionsAssets: assetIntentPattern.test(intent ?? '') }),
    chosenPaths: [],
    probePath: null,
    chosenSet: new Set(),
    collabMult: new Map(),
    exclusiveSubs: new Set(),
  };
}

/**
 * @param {string} repositoryRoot
 * @param {{ intent?: string, discovery: any }} params
 * @param {any} [workspaceObservation]
 * @param {{ explicitTargetPaths?: string[], contextData?: any }} [options]
 */
export function buildSourceEvidence(repositoryRoot, { intent = '', discovery }, workspaceObservation = null, { explicitTargetPaths = [], contextData = null } = {}) {
  const textFiles = discovery.files.filter(({ kind }) => kind === 'UTF8_TEXT');
  const filesByPath = new Map(textFiles.map((file) => [file.path, file]));
  const smallWorkspace = textFiles.reduce((total, { bytes }) => total + bytes, 0) <= sourceEvidenceByteLimit;
  const entrypoints = textFiles.map(({ path }) => path).filter(isEntrypointPath);
  const sourceRoots = resolveDiscoverySourceRoots(discovery);

  const { targetDirs, targetPrefixes, explicitFilePaths, excludedFilePaths } = resolveDiscoveryScope(textFiles, intent, contextData, sourceRoots);
  const excludedSet = new Set(excludedFilePaths);
  const flagExplicitPaths = [...new Set((explicitTargetPaths ?? []).filter((p) => filesByPath.has(p)))].sort(compareCodeUnits);
  const strictFlagMode = flagExplicitPaths.length > 0;
  const explicitSet = new Set(strictFlagMode ? flagExplicitPaths : explicitFilePaths.filter((p) => filesByPath.has(p)));

  const symbolsByPath = buildSymbolsByPath(discovery.workspaceSkeleton);
  const { bytesByPath, textByPath, cleanLinesByPath, commentLinesByPath, prodFiles: loadedProdFiles } = loadCandidateSourceFiles({
    repositoryRoot, textFiles, workspaceObservation, strictFlagMode, smallWorkspace, explicitSet, intent,
  });

  const prodFiles = loadedProdFiles.filter(({ path }) => !excludedSet.has(path));
  const terms = extractIntentQuery(intent);
  const queryTerms = [...terms.entries()];
  const { fileHits, dfByTerm } = indexFileHits({ prodFiles, cleanLinesByPath, commentLinesByPath, symbolsByPath, queryTerms, explicitSet });
  boostRareCodeLiterals(queryTerms, dfByTerm, fileHits);

  if (smallWorkspace) {
    return buildSmallWorkspaceEvidence({
      textFiles, bytesByPath, fileHits, entrypoints, strictFlagMode, flagExplicitPaths,
      explicitSet, excludedSet, targetDirs, targetPrefixes, sourceRoots, contextData,
    });
  }

  const astOptions = {
    ...(workspaceObservation?.astAnalysis ? { astAnalysis: workspaceObservation.astAnalysis } : {}),
    astLanguages: loadProjectConfig(repositoryRoot).astLanguages,
  };
  const ctx = buildLargeWorkspaceContext({
    intent, prodFiles, bytesByPath, textByPath, symbolsByPath, fileHits, dfByTerm,
    terms, queryTerms, explicitSet, flagExplicitPaths, strictFlagMode, contextData, astOptions,
  });
  const hasStrongMatch = selectLargeWorkspacePaths(ctx);
  updateLargeDiscoveryContext(ctx, hasStrongMatch);
  appendRankedCandidates(ctx);
  if (ctx.chosenPaths.length === 0) return [];
  const budgetByPath = allocateFileBudgets(ctx.chosenPaths, bytesByPath, explicitSet, ctx.probePath);
  return sliceChosenEvidence({ chosenPaths: ctx.chosenPaths, budgetByPath, bytesByPath, textByPath, fileHits, idfByTerm: ctx.idfByTerm });
}
