import { Buffer } from 'node:buffer';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { compareCodeUnits, escapeRegex, sha256 } from './canonical_json.mjs';
import { isProductTestPath, splitRootRelativePath } from './workspace_observer.mjs';
import { extractAstImports } from './workspace_skeleton.mjs';

export const sourceEvidenceByteLimit = 14_336;
const fullFileCapPrimary = 10_240;
const fullFileCapSecondary = 6_144;
const megaWindowCapPrimary = 7_168;
const megaWindowCapSecondary = 4_608;
const maxLargeWorkspaceFiles = 2;

const entrypointPattern = /(?:^|\/)(?:index|main|__main__|mod|entrypoint|run|app)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh)$/iu;
const codeFilePattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|bash)$/iu;
const testHelperPathPattern = /(?:^|\/)(?:tests?|__tests__|__mocks__)\//iu;

export const isEntrypointPath = (filePath) => entrypointPattern.test(filePath);
export const stripDiacritics = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const isFallbackOnlyEvidence = (ev) => Array.isArray(ev) && ev.length === 1
  && (ev[0].selection === 'ENTRYPOINT_PREFIX' || ev[0].selection === 'FULL_SOURCE');

// Ponte genérica enxuta PT->EN de engenharia de software.
const genericPtEnAliases = {
  arrastar: ['drag', 'drop'], arrasto: ['drag', 'drop'],
  excluir: ['delete'], exclui: ['delete'], exclusao: ['delete'], deletar: ['delete'],
  autenticacao: ['auth', 'key'], autenticar: ['auth', 'key'],
  sincronizacao: ['sync'], sincronizar: ['sync'],
  persistencia: ['persist'], persistir: ['persist'], conflito: ['conflict'],
  relatorio: ['analysis'], relatorios: ['analysis'], analise: ['analysis'],
  erro: ['error'], erros: ['error'], falha: ['error'],
  chave: ['key'], chaves: ['key'], relogio: ['clock'],
  horario: ['schedule'], horarios: ['schedule'], agendamento: ['schedule'],
  acessibilidade: ['aria', 'inert', 'focus'],
  criptografia: ['crypto', 'encrypt'], criptografar: ['crypto', 'encrypt'], descriptografia: ['decrypt'],
  migracao: ['migrate'], migracoes: ['migrate'], validacao: ['valid'], validar: ['valid'],
  sanitizacao: ['sanitize'], sanitizados: ['sanitize'], arquivar: ['archive'],
  nota: ['note'], notas: ['note'], calendario: ['calendar'], grafico: ['chart'],
  modal: ['modal'], modais: ['modal'], alerta: ['confirm', 'warning'], alertas: ['confirm', 'warning'],
  ia: ['ai'], cor: ['color'], cores: ['color'], icone: ['icon'], icones: ['icon'],
  gesto: ['swipe', 'touch'], gestos: ['swipe', 'touch'], emblema: ['badge'], grade: ['grid'],
  marco: ['milestone'], marcos: ['milestone'], cabecalho: ['header'], fila: ['queue'], temporizador: ['timer'],
  idioma: ['lang', 'i18n', 'locale'], idiomas: ['lang', 'i18n', 'locale'],
  traducao: ['translat', 'i18n', 'locale'], traducoes: ['translat', 'i18n', 'locale'],
  requisicao: ['request'], requisicoes: ['request'],
  numero: ['number'], numeros: ['number'], data: ['date'], datas: ['date'],
  formulario: ['form'], busca: ['search'], sessao: ['session'], sessoes: ['session'],
  assinatura: ['signature'], pagina: ['page'], paginas: ['page'],
  rede: ['network'], conexao: ['network', 'online'], binario: ['bit', 'bitmask'],
  importar: ['import'], exportar: ['export'],
  offline: ['sw', 'offline', 'cache'], cache: ['cache', 'sw'],
  serviceworker: ['sw'], pwa: ['sw', 'manifest'],
};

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
  'condicao', 'risco', 'regra', 'forma', 'fluxo', 'projeto', 'usuario', 'dispositivo', 'sistema', 'dados', 'aplicativo',
  'existente', 'existentes', 'antigos', 'antigas', 'novas', 'novos', 'grande', 'grandes', 'pesada', 'diretamente', 'via',
  'hoje', 'agora', 'diante', 'apenas', 'somente', 'unico', 'unica', 'antes', 'depois', 'contra', 'apos', 'pos', 'vez',
  'texto', 'plano', 'vazar', 'restaure', 'loop', 'permanente', 'permanentemente', 'silenciosa', 'vestigios',
  'comportamento', 'comparaveis', 'compativeis', 'complexidade', 'consistencia', 'observavel', 'observaveis',
  'rastreaveis', 'falsificaveis', 'pendentes', 'explicita', 'explicitas', 'explicitos', 'explicito', 'alternativas',
  'recomendacao', 'justificada', 'autorizada', 'autorizadas', 'implemente', 'examine', 'encontrar', 'provas',
  'decisoes', 'efeitos', 'trecho', 'origem', 'evidencias', 'evidencia',
  'src', 'source', 'root', 'code', 'file', 'files', 'produto', 'contrato', 'demanda', 'teste', 'testes', 'rejeitar',
  'const', 'return', 'async', 'await', 'function', 'class', 'default', 'interface', 'type',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'when', 'where', 'into', 'only', 'without',
  'ensure', 'audit', 'fix', 'make', 'keep', 'avoid', 'prevent', 'update', 'create', 'change', 'should', 'must', 'does',
]);

const isAnyTestHelper = (p) => isProductTestPath(p) || testHelperPathPattern.test(p) || /vitest\.setup/iu.test(p);
const getAliases = (w) => (Object.hasOwn(genericPtEnAliases, w) ? genericPtEnAliases[w] : []);
const longestPrefixLen = (p, pfxs) => [...(pfxs ?? [])].reduce((m, x) => (p?.startsWith(x) && x.length > m ? x.length : m), 0);

function normalizeMorph(token) {
  let t = stripDiacritics(token);
  const deriv = t.replace(/(?:izacoes|izacao|izations|ization|acoes|acao|ations|ation|encias|encia|encies|ency|ence|izador|adores|ador|ator|izar|ize)$/u, '');
  if (deriv !== t && deriv.length >= 5) t = deriv;
  if (t.length >= 5 && t.endsWith('ais')) return `${t.slice(0, -3)}al`;
  if (t.length >= 5 && t.endsWith('es') && !t.endsWith('tes') && !t.endsWith('les')) return t.slice(0, -1);
  if (t.length >= 5 && t.endsWith('s') && !t.endsWith('ss') && !t.endsWith('us') && !t.endsWith('is')) return t.slice(0, -1);
  return t;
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
  if ((minLen >= 5 || (minLen === 4 && maxLen <= 5)) && (queryTerm.startsWith(a) || a.startsWith(queryTerm))) {
    return 'prefix';
  }
  const rA = a.length >= 6 && a.endsWith('e') ? a.slice(0, -1) : a;
  const rB = queryTerm.length >= 6 && queryTerm.endsWith('e') ? queryTerm.slice(0, -1) : queryTerm;
  return ((rA.length >= 5 && rB.startsWith(rA)) || (rB.length >= 5 && rA.startsWith(rB))) ? 'prefix' : null;
}

const tokensMatch = (codeToken, queryTerm) => normTokensMatch(normalizeMorph(codeToken), queryTerm);

const stripJsCommentsPreserveLines = (text) => text.replace(
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
  (m, str) => (str !== undefined ? str : m.replace(/[^\n]/gu, ' ')),
);

function extractIntentQuery(intent) {
  const raw = intent ?? '';
  const terms = new Map();
  const addTerm = (canonical, literal = null, boost = 1.0, isCodeLit = false, isSplitPart = false) => {
    const c = isCodeLit ? stripDiacritics(canonical) : normalizeMorph(canonical);
    if (!c || (c.length < 3 && !shortCodeTerms.has(c)) || discoveryStopwords.has(c)) return;
    const entry = terms.get(c) ?? { literals: new Set(), boost, isCodeLit, isSplitPart };
    entry.boost = Math.max(entry.boost, boost);
    if (isCodeLit) entry.isCodeLit = true;
    if (!isSplitPart) entry.isSplitPart = false;
    if (literal) entry.literals.add(literal);
    terms.set(c, entry);
  };
  const addWordOrAlias = (word, boost, aliasBoost, isSplitPart = false) => {
    const low = stripDiacritics(word);
    if (discoveryStopwords.has(low)) return;
    const aliases = getAliases(low);
    if (aliases.length > 0) {
      for (const a of aliases) addTerm(a, a, aliasBoost, false, isSplitPart);
    } else if (low.length >= 3 || (!isSplitPart && shortCodeTerms.has(low))) {
      addTerm(low, isSplitPart ? null : low, boost, false, isSplitPart);
    }
  };

  for (const m of raw.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*(?:-[A-Za-z0-9_$]+)+|_[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z0-9]+[A-Za-z0-9]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*/gu)) {
    if (m[0].length < 4) continue;
    addTerm(m[0], m[0], 2.3, true);
    const partBoost = m[0].includes('-') ? 0.65 : 0.40;
    for (const part of splitIdentifierParts(m[0])) addWordOrAlias(part, partBoost, 1.0, true);
  }
  for (const m of raw.matchAll(/(?<![A-Za-z0-9])([345]\d{2})(?![A-Za-z0-9])/gu)) addTerm(m[1], m[1], 1.8, true);
  for (const m of raw.matchAll(/[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9_-]{1,}/gu)) {
    if (m[0].includes('-')) {
      for (const seg of m[0].split('-')) addWordOrAlias(seg, 0.65, 1.0, true);
    } else {
      addWordOrAlias(m[0], 1.0, 1.35, false);
    }
  }
  return terms;
}

function decodeUtf8Prefix(bytes, byteLimit) {
  for (let end = Math.min(bytes.byteLength, byteLimit); end > 0; end -= 1) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)); } catch { /* retry boundary */ }
  }
  return '';
}

function verifiedTextSource(repositoryRoot, entry, workspaceObservation = null) {
  const obs = workspaceObservation?.sourceBytesByPath?.get(entry.path);
  if (obs !== undefined) {
    if (obs.byteLength !== entry.bytes) throw new Error(`semantic_source_changed:${entry.path}`);
    return obs;
  }
  const abs = resolve(repositoryRoot, entry.path);
  const stat = lstatSync(abs);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`semantic_source_changed:${entry.path}`);
  const bytes = readFileSync(abs);
  if (bytes.byteLength !== entry.bytes || sha256(bytes) !== entry.digest) throw new Error(`semantic_source_changed:${entry.path}`);
  return bytes;
}

export function prioritizeWorkspaceSkeleton(skeleton, intent, entrypoints = [], maxPromptSymbols = 24, targetPrefixes = new Set()) {
  if (!skeleton || !Array.isArray(skeleton.symbols)) return skeleton;
  const queryTerms = [...extractIntentQuery(intent).entries()];
  const entrySet = new Set(entrypoints);
  const pathPartsCache = new Map();
  const scoreSym = (sym) => {
    const p = sym.path ?? '';
    let pParts = pathPartsCache.get(p);
    if (!pParts) {
      pParts = splitIdentifierParts(p.replace(/\.[^.]+$/u, '')).map(normalizeMorph);
      pathPartsCache.set(p, pParts);
    }
    let sc = (sym.docComment?.includes('@deprecated') ? -20 : 0)
      + (isAnyTestHelper(p) || p.includes('/scripts/') ? -15 : 0)
      + (entrySet.has(p) ? 4 : 0) + (sym.exported ? 3 : 0);
    const lowName = stripDiacritics(sym.name);
    const morphName = normalizeMorph(sym.name);
    const nameParts = splitIdentifierParts(sym.name).map(normalizeMorph);
    for (const [t, meta] of queryTerms) {
      if (lowName === t || morphName === t || meta.literals.has(sym.name)) { sc += 12 * meta.boost; continue; }
      if (meta.isCodeLit) continue;
      let hit = 0;
      for (const x of pParts) { const m = normTokensMatch(x, t); if (m) hit = Math.max(hit, m === 'exact' ? 3 : 1.5); }
      for (const x of nameParts) { const m = normTokensMatch(x, t); if (m) hit = Math.max(hit, m === 'exact' ? 6 : 3); }
      if (hit > 0) sc += hit * meta.boost;
    }
    if (sc > 0 && targetPrefixes?.size > 0) sc += Math.min(Math.floor(longestPrefixLen(p, targetPrefixes) / 4), 10);
    return sc;
  };
  const sorted = [...skeleton.symbols].map((sym) => ({ sym, score: scoreSym(sym) }))
    .sort((a, b) => b.score - a.score || compareCodeUnits(a.sym.path, b.sym.path) || a.sym.startLine - b.sym.startLine || compareCodeUnits(a.sym.name, b.sym.name))
    .slice(0, maxPromptSymbols).map(({ sym }) => sym);
  return { schema: skeleton.schema, symbolCount: sorted.length, symbols: sorted };
}

export function resolveDiscoveryScope(textFiles, intent, contextData = null, sourceRoots = ['src', 'app', 'lib']) {
  if (contextData?.targetDirs && contextData?.targetPrefixes && contextData?.explicitFilePaths) {
    return { targetDirs: new Set(contextData.targetDirs), targetPrefixes: new Set(contextData.targetPrefixes), explicitFilePaths: contextData.explicitFilePaths };
  }
  const targetDirs = new Set();
  const targetPrefixes = new Set();
  if (!intent) return { targetDirs, targetPrefixes, explicitFilePaths: [] };

  const rootsBySubdir = new Map();
  const filesByRel = new Map();
  const filesByRelNoExt = new Map();
  const filesByBase = new Map();
  for (const { path: p } of textFiles) {
    const { root, rel } = splitRootRelativePath(p, sourceRoots);
    if (rel && !filesByRel.has(rel)) filesByRel.set(rel, p);
    const noExt = rel.replace(/\.[^/.]+$/u, '');
    if (noExt && !isAnyTestHelper(p) && !filesByRelNoExt.has(noExt)) filesByRelNoExt.set(noExt, p);
    if (!isAnyTestHelper(p)) { const b = p.split('/').pop(); if (b) filesByBase.set(b, [...(filesByBase.get(b) ?? []), p]); }
    const parts = rel.split('/').filter(Boolean);
    if (root && parts.length > 1) { if (!rootsBySubdir.has(parts[0])) rootsBySubdir.set(parts[0], new Set()); rootsBySubdir.get(parts[0]).add(root); }
  }

  const rootList = [...new Set([...sourceRoots, 'src', 'app', 'lib', 'test', 'tests'])];
  const rootBareSet = new Set(rootList.flatMap((r) => [r, `${r}/`]));
  const fullRe = new RegExp(`\\b(?:${rootList.map(escapeRegex).join('|')})\\/(?!\\.\\.(?:\\/|$))[^\\s\`'"<>()\\[\\]{}]+`, 'gu');
  const normPaths = new Set((intent.match(fullRe) || []).map((m) => m.replace(/[.,;:!?]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '').trim()).filter(Boolean));
  for (const rawM of intent.match(/(?:^|[\s`'"(])\/?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?=$|[\s`'"):,;!?])/gu) || []) {
    const cl = rawM.trim().replace(/^['"`(/]+/u, '').replace(/[.,;:!?)'"`]+$/u, '').replace(/:L?\d+(?::\d+|-L?\d+)?$/u, '');
    const hit = cl && !cl.includes('..') ? (filesByRel.get(cl) ?? filesByRelNoExt.get(cl)) : null;
    if (hit) normPaths.add(hit);
  }
  for (const m of intent.matchAll(/\b([A-Za-z0-9_.-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|json|css))\b/gu)) {
    if (filesByBase.get(m[1])?.length === 1) normPaths.add(filesByBase.get(m[1])[0]);
  }
  for (const p of normPaths) {
    const { root, rel } = splitRootRelativePath(p, sourceRoots);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length > 1) targetDirs.add(parts[0]);
    const dirPfx = /\.[a-zA-Z0-9]+$/u.test(p) ? p.slice(0, p.lastIndexOf('/') + 1) : (root && parts.length >= 1 ? (p.endsWith('/') ? p : `${p}/`) : '');
    if (dirPfx && !rootBareSet.has(dirPfx)) targetPrefixes.add(dirPfx);
  }
  const addSubdir = (sub) => {
    const roots = rootsBySubdir.get(sub);
    if (!roots || discoveryStopwords.has(sub)) return;
    targetDirs.add(sub);
    for (const r of roots) targetPrefixes.add(`${r}/${sub}/`);
  };
  for (const w of stripDiacritics(intent).split(/[^a-z0-9_$-]+/i).filter((x) => x.length >= 3)) {
    addSubdir(w);
    for (const a of getAliases(w)) addSubdir(a);
  }
  return { targetDirs, targetPrefixes, explicitFilePaths: [...normPaths].filter((p) => !rootBareSet.has(p)) };
}

// Grafo direto 1-hop via AST (sem parser regex de barrels): calcula inDegree e identifica fachadas puras de re-export.
function buildImportGraph(prodFiles, textByPath, symbolsByPath) {
  const observedSet = new Set(prodFiles.map((f) => f.path));
  const resolveLocal = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = posix.normalize(posix.join(dirname(from), spec)).replace(/\.(?:js|mjs|cjs|ts|tsx)$/u, '');
    return [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`].find((c) => observedSet.has(c)) ?? null;
  };
  const importsByFile = new Map();
  const importedByFile = new Map();
  const inDegree = new Map();
  const isBarrelFacade = new Map();

  for (const { path: p } of prodFiles) {
    const syms = symbolsByPath.get(p) ?? [];
    const fns = syms.filter((s) => s.kind === 'FUNCTION' || s.kind === 'CLASS').length;
    const reexports = syms.filter((s) => s.signature.startsWith('export {') && s.signature.includes(' from ')).length
      + ((textByPath.get(p).match(/^\s*export\s+\*\s+from\b/gmu) ?? []).length);
    if ((reexports >= 2 && fns <= 1) || (reexports >= 1 && fns === 0)) isBarrelFacade.set(p, true);

    const resolved = [];
    const seen = new Set();
    for (const imp of extractAstImports(p, textByPath.get(p))) {
      const target = resolveLocal(p, imp.specifier);
      if (!target || target === p) continue;
      resolved.push({ target, names: imp.names });
      importedByFile.set(target, [...(importedByFile.get(target) ?? []), { caller: p, names: imp.names }]);
      if (!seen.has(target)) { seen.add(target); inDegree.set(target, (inDegree.get(target) ?? 0) + 1); }
    }
    importsByFile.set(p, resolved);
  }
  return { importsByFile, importedByFile, inDegree, isBarrelFacade };
}

function indexFileHits(prodFiles, cleanLinesByPath, symbolsByPath, queryTerms, explicitSet) {
  const codeLitRe = new Map();
  for (const [t, meta] of queryTerms) {
    const lits = meta.isCodeLit ? [...meta.literals].filter(Boolean) : [];
    if (lits.length > 0) codeLitRe.set(t, new RegExp(`(?<![A-Za-z0-9])${lits.map(escapeRegex).join('|')}(?![A-Za-z0-9])`, 'iu'));
  }

  const fileHits = new Map();
  const dfByTerm = new Map(queryTerms.map(([t]) => [t, 0]));
  for (const { path: p } of prodFiles) {
    const syms = symbolsByPath.get(p) ?? [];
    const cleanLines = cleanLinesByPath.get(p);
    const bodyLines = [];
    const bodyTokLines = new Map();
    let inImport = false;
    for (let i = 0; i < cleanLines.length; i += 1) {
      const cl = cleanLines[i];
      if (!inImport && /^\s*import\b/u.test(cl)) { inImport = !cl.includes(';') && !/from\s+['"]/u.test(cl); continue; }
      if (inImport) { if (cl.includes(';') || /from\s+['"]/u.test(cl)) inImport = false; continue; }
      bodyLines.push({ ln: i + 1, text: cl });
      for (const part of splitIdentifierParts(cl)) {
        const norm = normalizeMorph(part);
        if (!bodyTokLines.has(norm)) bodyTokLines.set(norm, new Set());
        bodyTokLines.get(norm).add(i + 1);
      }
    }
    const bodyTokList = [...bodyTokLines.keys()];
    const bodyText = bodyLines.map((b) => b.text).join('\n');
    const noExt = p.replace(/\.[^.]+$/u, '');
    const slash = noExt.lastIndexOf('/');
    const baseToks = splitIdentifierParts(slash >= 0 ? noExt.slice(slash + 1) : noExt).map(normalizeMorph);
    const dirToks = slash >= 0 ? splitIdentifierParts(noExt.slice(0, slash)).map(normalizeMorph) : [];
    const symToks = new Map(syms.map((s) => [s, splitIdentifierParts(s.name).map(normalizeMorph)]));

    const matched = new Map();
    for (const [term, meta] of queryTerms) {
      let best = 0;
      let isDef = false;
      const hitLines = new Set();
      const hitSpans = [];
      if (!meta.isCodeLit) {
        for (const bt of baseToks) { const m = normTokensMatch(bt, term); if (m) { best = Math.max(best, (m === 'exact' ? 5.6 : 3.0) * meta.boost); isDef = true; } }
        for (const dt of dirToks) { const m = normTokensMatch(dt, term); if (m) best = Math.max(best, (m === 'exact' ? 2.0 : 1.1) * meta.boost); }
      }
      for (const s of syms) {
        const isPublic = s.exported !== false;
        if (stripDiacritics(s.name) === term || normalizeMorph(s.name) === term || meta.literals.has(s.name)) {
          best = Math.max(best, (isPublic ? 6.0 : 2.6) * meta.boost);
          if (isPublic) isDef = true;
          hitLines.add(s.startLine); hitSpans.push([s.startLine, s.endLine ?? s.startLine]); continue;
        }
        if (!meta.isCodeLit && symToks.get(s).some((st) => {
          const m = normTokensMatch(st, term);
          if (!m) return false;
          best = Math.max(best, (isPublic ? (m === 'exact' ? 3.8 : 2.0) : (m === 'exact' ? 2.2 : 1.2)) * meta.boost);
          if (isPublic && m === 'exact') isDef = true;
          hitLines.add(s.startLine); hitSpans.push([s.startLine, s.endLine ?? s.startLine]);
          return true;
        })) continue;
      }
      if (meta.isCodeLit) {
        const re = codeLitRe.get(term);
        if (re?.test(bodyText)) {
          const special = [...meta.literals].some((l) => /[-_]|[345]\d{2}/u.test(l));
          best = Math.max(best, (special ? 3.8 : 2.0) * meta.boost);
          if (special) isDef = true;
          for (const { ln, text: lt } of bodyLines) if (re.test(lt)) hitLines.add(ln);
        }
      } else {
        const srcKeys = bodyTokLines.has(term) ? [term] : bodyTokList.filter((bt) => normTokensMatch(bt, term));
        for (const k of srcKeys) for (const ln of bodyTokLines.get(k)) hitLines.add(ln);
        if (srcKeys.length > 0) best = Math.max(best, 1.5 * meta.boost);
      }
      if (best > 0) { matched.set(term, { channelScore: best, hitLines, hitSpans, isDef }); dfByTerm.set(term, dfByTerm.get(term) + 1); }
    }
    if (matched.size > 0 || explicitSet.has(p)) fileHits.set(p, matched);
  }
  return { fileHits, dfByTerm };
}

// Extrator O(L) via prefix-sum (1–2 janelas centradas em picos AST/léxicos), usado só em mega-arquivos.
function extractFileWindows({ filePath, lines, limit, totalBytes, matched, idfByTerm }) {
  const n = lines.length;
  const weights = new Float64Array(n + 1);
  for (const [term, info] of matched.entries()) {
    const w = Math.min(info.channelScore, 5.0) * Math.pow(idfByTerm.get(term) ?? 1.5, 1.3);
    for (const ln of info.hitLines) if (ln >= 1 && ln <= n) weights[ln] += w;
    for (const [s0, s1] of info.hitSpans) {
      if (s1 - s0 <= 80) for (let ln = Math.max(1, s0); ln <= Math.min(n, s1); ln += 1) weights[ln] += w * 0.35;
    }
  }

  const maxWins = limit >= 4_500 && totalBytes > 10_000 ? 2 : 1;
  const centers = [];
  for (let k = 0; k < maxWins; k += 1) {
    const pref = new Float64Array(n + 1);
    for (let i = 1; i <= n; i += 1) pref[i] = pref[i - 1] + weights[i];
    let bestStart = 1; let bestEnd = 1; let bestVal = 0;
    for (let i = 1; i <= n; i += 1) {
      const val = pref[Math.min(n, i + 24)] - pref[Math.max(1, i - 24) - 1];
      if (val > bestVal + 1e-6) { bestVal = val; bestStart = i; bestEnd = i; }
      else if (bestVal > 0 && Math.abs(val - bestVal) <= 1e-6 && i === bestEnd + 1) bestEnd = i;
    }
    if (bestVal <= 0 || (k > 0 && bestVal < centers[0].score * 0.28)) break;
    const center = Math.round((bestStart + bestEnd) / 2);
    centers.push({ center, score: bestVal });
    for (let j = Math.max(1, center - 55); j <= Math.min(n, center + 55); j += 1) weights[j] = 0;
  }
  if (centers.length === 0) centers.push({ center: 1, score: 1 });

  const expand = (s0, e0, cap) => {
    let s = s0; let e = e0;
    while (s > 0 || e < n) {
      const ns = s > 0 ? s - 1 : s;
      const ne = e < n ? e + 1 : e;
      if (Buffer.byteLength(lines.slice(ns, ne).join('\n'), 'utf8') > cap) break;
      s = ns; e = ne;
    }
    return [s + 1, e];
  };

  const totalScore = centers.reduce((a, c) => a + c.score, 0) || 1;
  const intervals = centers.map(({ center, score }) => {
    const share = centers.length === 1 ? limit : Math.max(Math.floor(limit * 0.42), Math.min(Math.floor(limit * 0.58), Math.floor(limit * (score / totalScore))));
    return expand(center - 1, center, share);
  }).sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const iv of intervals) {
    const prev = merged[merged.length - 1];
    if (prev && iv[0] <= prev[1] + 16) prev[1] = Math.max(prev[1], iv[1]);
    else merged.push([...iv]);
  }
  if (merged.length === 1) merged[0] = expand(merged[0][0] - 1, merged[0][1], limit);

  const out = [];
  let usedBytes = 0;
  for (const [s, e] of merged) {
    const avail = limit - usedBytes;
    if (avail <= 0) break;
    let content = lines.slice(s - 1, e).join('\n');
    let chunkBytes = Buffer.byteLength(content, 'utf8');
    if (chunkBytes > avail) { content = decodeUtf8Prefix(Buffer.from(content, 'utf8'), avail); chunkBytes = Buffer.byteLength(content, 'utf8'); }
    if (chunkBytes > 0) {
      usedBytes += chunkBytes;
      out.push({ path: filePath, content, startLine: s, endLine: s + content.split('\n').length - 1, truncated: chunkBytes < totalBytes, selection: 'LEXICAL_WINDOW', consumedBytes: chunkBytes });
    }
  }
  return out;
}

// Alocação Full-File-First para 1–3 alvos: protege Pick #1 integral e distribui sobra proporcionalmente.
function allocateFileBudgets(chosenPaths, bytesByPath, explicitSet, constHeavySet) {
  const wants = chosenPaths.map((p, idx) => {
    const bytes = bytesByPath.get(p).byteLength;
    const isPrimary = idx === 0 || explicitSet.has(p);
    const isDataHeavy = !explicitSet.has(p) && constHeavySet.has(p);
    const isMega = isDataHeavy || bytes > (isPrimary ? fullFileCapPrimary : fullFileCapSecondary);
    const want = isDataHeavy ? Math.min(bytes, 4_600) : (isMega ? (isPrimary ? megaWindowCapPrimary : megaWindowCapSecondary) : bytes);
    return { p, bytes, isPrimary, want };
  });
  const budget = new Map();
  if (wants.reduce((acc, w) => acc + w.want, 0) <= sourceEvidenceByteLimit) {
    for (const w of wants) budget.set(w.p, w.want);
    return budget;
  }
  let rem = sourceEvidenceByteLimit;
  for (const w of wants) {
    const floor = Math.min(w.want, w.isPrimary ? 4_608 : 3_200, rem);
    budget.set(w.p, floor);
    rem -= floor;
  }
  for (const w of wants) {
    const add = Math.min(w.want - budget.get(w.p), rem);
    if (add > 0) { budget.set(w.p, budget.get(w.p) + add); rem -= add; }
  }
  return budget;
}

export function buildSourceEvidence(repositoryRoot, { intent = '', discovery }, workspaceObservation = null, explicitTargetPaths = [], contextData = null) {
  const textFiles = discovery.files.filter(({ kind }) => kind === 'UTF8_TEXT');
  const filesByPath = new Map(textFiles.map((file) => [file.path, file]));
  const smallWorkspace = textFiles.reduce((total, { bytes }) => total + bytes, 0) <= sourceEvidenceByteLimit;
  const entrypoints = textFiles.map(({ path }) => path).filter(isEntrypointPath);
  const sourceRoots = discovery.sourceRoots ?? (discovery.sourceRoot ? discovery.sourceRoot.split(',') : ['src']);
  const dirOfPath = (fp) => { const p = splitRootRelativePath(fp, sourceRoots).rel.split('/').filter(Boolean); return p.length > 1 ? p[0] : ''; };

  const { targetDirs, targetPrefixes, explicitFilePaths } = resolveDiscoveryScope(textFiles, intent, contextData, sourceRoots);
  const flagExplicitPaths = [...new Set((explicitTargetPaths ?? []).filter((p) => filesByPath.has(p)))].sort(compareCodeUnits);
  const strictFlagMode = flagExplicitPaths.length > 0;
  const explicitSet = strictFlagMode
    ? new Set(flagExplicitPaths)
    : new Set(explicitFilePaths.filter((p) => filesByPath.has(p)));

  const mentionsTests = /\b(?:test|tests|teste|testes|spec|vitest|property)\b/iu.test(intent);
  const mentionsAssets = /\b(?:locale|locales|i18n|css|stylesheet)\b/iu.test(intent);
  const symbolsByPath = new Map();
  for (const sym of discovery.workspaceSkeleton?.symbols ?? []) symbolsByPath.set(sym.path, [...(symbolsByPath.get(sym.path) ?? []), sym]);

  const dec = new TextDecoder('utf-8', { fatal: false });
  const bytesByPath = new Map();
  const textByPath = new Map();
  const cleanLinesByPath = new Map();
  const prodFiles = [];
  for (const f of textFiles) {
    if (strictFlagMode && !explicitSet.has(f.path)) continue;
    if (!smallWorkspace && !explicitSet.has(f.path)) {
      if (!mentionsTests && isAnyTestHelper(f.path)) continue;
      if (!mentionsAssets && !codeFilePattern.test(f.path)) continue;
    }
    const raw = verifiedTextSource(repositoryRoot, f, workspaceObservation);
    const txt = dec.decode(raw);
    bytesByPath.set(f.path, raw);
    textByPath.set(f.path, txt);
    cleanLinesByPath.set(f.path, stripJsCommentsPreserveLines(txt).split('\n'));
    prodFiles.push(f);
  }

  const terms = extractIntentQuery(intent);
  const queryTerms = [...terms.entries()];
  const { fileHits, dfByTerm } = indexFileHits(prodFiles, cleanLinesByPath, symbolsByPath, queryTerms, explicitSet);
  for (const [term, meta] of queryTerms) {
    if (!meta.isCodeLit || (dfByTerm.get(term) ?? 0) > 2) continue;
    for (const m of fileHits.values()) { const info = m.get(term); if (info) { info.channelScore = Math.max(info.channelScore, 4.8 * meta.boost); info.isDef = true; } }
  }

  if (smallWorkspace) {
    let selectedPaths = strictFlagMode ? flagExplicitPaths : textFiles.map((f) => f.path);
    if (!strictFlagMode && textFiles.length > 1) {
      const hasScope = explicitSet.size > 0 || targetDirs.size > 0 || targetPrefixes.size > 0;
      const strong = [...fileHits.entries()].filter(([p, m]) => !isEntrypointPath(p) && [...m.values()].some((i) => (i.isDef || i.channelScore >= 2.5) && i.channelScore >= 2.0)).map(([p]) => p);
      const base = entrypoints.length > 0 ? entrypoints : [textFiles[0].path];
      selectedPaths = !hasScope && strong.length === 0 ? base : [...new Set([
        ...base, ...explicitSet,
        ...(hasScope ? textFiles.map((f) => f.path).filter((p) => targetDirs.has(dirOfPath(p)) || [...targetPrefixes].some((pref) => p.startsWith(pref))) : []),
        ...strong,
      ])];
    }
    if (contextData && typeof contextData === 'object') {
      if (strictFlagMode) contextData.hasStrongMatch = true;
      contextData.lexicalSilence = false;
    }
    const evidence = [];
    let rem = sourceEvidenceByteLimit;
    for (const p of selectedPaths) {
      const buf = rem > 0 ? bytesByPath.get(p) : null;
      if (!buf) continue;
      const content = decodeUtf8Prefix(buf, Math.min(buf.byteLength, rem));
      const consumed = Buffer.byteLength(content, 'utf8');
      rem -= consumed;
      evidence.push({ path: p, content, startLine: 1, endLine: content.split('\n').length, truncated: consumed < buf.byteLength, selection: 'FULL_SOURCE' });
    }
    return evidence;
  }

  const { importsByFile, importedByFile, inDegree, isBarrelFacade } = buildImportGraph(prodFiles, textByPath, symbolsByPath);
  const N = Math.max(prodFiles.length, 1);
  const hubThreshold = Math.max(16, Math.floor(N * 0.22));
  const idfByTerm = new Map(queryTerms.map(([t]) => [t, Math.log((N + 1) / ((dfByTerm.get(t) || 1) + 1)) + 0.5]));
  const constHeavySet = new Set(prodFiles.filter((f) => {
    const syms = symbolsByPath.get(f.path) ?? [];
    const fnCount = syms.filter((s) => s.kind === 'FUNCTION' || s.kind === 'CLASS').length;
    return syms.length >= 6 && fnCount > 0 && (fnCount / syms.length) < 0.25 && (bytesByPath.get(f.path)?.byteLength ?? 0) > 6_000;
  }).map((f) => f.path));

  const qualityFactor = (p) => {
    if (explicitSet.has(p)) return 1.0;
    const hasFn = (symbolsByPath.get(p) ?? []).some((s) => s.kind === 'FUNCTION' || s.kind === 'CLASS');
    if (isAnyTestHelper(p) || !codeFilePattern.test(p) || isBarrelFacade.get(p) || isEntrypointPath(p)) return 0.25;
    if ((inDegree.get(p) ?? 0) >= hubThreshold) return 0.40;
    if (!hasFn) return 0.20;
    return constHeavySet.has(p) ? 0.55 : 1.0;
  };

  const termCover = new Map(queryTerms.map(([t]) => [t, 0]));
  const isSpec = (t) => (dfByTerm.get(t) ?? N) <= Math.max(6, N * 0.28);
  const isSpecHit = (name) => splitIdentifierParts(name).some((pt) => queryTerms.some(([t]) => isSpec(t) && tokensMatch(pt, t)));

  const chosenPaths = [];
  const chosenSet = new Set();
  const collabMult = new Map();
  const exclusiveSubs = new Set();

  const registerPick = (p, propagate = true) => {
    chosenPaths.push(p);
    chosenSet.add(p);
    for (const [t, info] of fileHits.get(p)?.entries() ?? []) {
      termCover.set(t, (termCover.get(t) ?? 0) + (info.isDef ? 1 : 0.5));
    }
    if (!propagate) return;
    for (const { target, names } of importsByFile.get(p) ?? []) {
      const deg = inDegree.get(target) ?? 0;
      if (chosenSet.has(target) || deg >= hubThreshold || isEntrypointPath(target) || isBarrelFacade.get(target) || isAnyTestHelper(target)) continue;
      if (names.some(isSpecHit)) collabMult.set(target, 1.45);
      if (deg === 1 && (bytesByPath.get(target)?.byteLength ?? Infinity) <= 2_500 && qualityFactor(target) >= 0.9) exclusiveSubs.add(target);
    }
    if ((inDegree.get(p) ?? 0) <= 3 && !isEntrypointPath(p) && !isBarrelFacade.get(p)) {
      for (const { caller, names } of importedByFile.get(p) ?? []) {
        if (!chosenSet.has(caller) && !isEntrypointPath(caller) && !isBarrelFacade.get(caller) && !isAnyTestHelper(caller) && names.some(isSpecHit)) {
          collabMult.set(caller, Math.max(collabMult.get(caller) ?? 1, 1.35));
        }
      }
    }
  };

  const maxExplicit = strictFlagMode ? flagExplicitPaths.length : Math.max(maxLargeWorkspaceFiles, Math.min(explicitSet.size, 4));
  for (const p of [...explicitSet].sort(compareCodeUnits).slice(0, maxExplicit)) registerPick(p, !strictFlagMode);

  const evalCand = (p) => {
    const matched = fileHits.get(p);
    const mult = collabMult.get(p) ?? 1;
    if (!matched || matched.size === 0) return { score: 0, hasSpecificDef: false, isCollab: false };
    let baseRel = 0; let nov = 0; let dist = 0; let hasSpecificDef = false;
    for (const [t, { channelScore, isDef }] of matched.entries()) {
      const w = channelScore * idfByTerm.get(t);
      baseRel += w;
      nov += w * ((termCover.get(t) ?? 0) > 0 ? 0.35 : 1.0);
      dist += 1;
      if (isDef && isSpec(t) && !terms.get(t)?.isSplitPart) hasSpecificDef = true;
    }
    const score = (0.30 * baseRel + 0.70 * nov)
      * (1 + Math.min(dist - 1, 4) * 0.15)
      * qualityFactor(p) * (hasSpecificDef || mult > 1 ? 1.0 : 0.40) * mult
      * (targetPrefixes.size > 0 && longestPrefixLen(p, targetPrefixes) > 0 ? 1.15 : 1.0);
    return { score, hasSpecificDef, isCollab: mult > 1 };
  };

  let topScore = 0;
  let hasStrongMatch = explicitSet.size > 0;
  if (!strictFlagMode) {
    while (chosenPaths.length < maxLargeWorkspaceFiles) {
      let best = { path: null, score: 0, hasSpecificDef: false };
      for (const f of prodFiles) {
        if (chosenSet.has(f.path) || isBarrelFacade.get(f.path)) continue;
        const c = evalCand(f.path);
        const hasFirst = chosenPaths.length > 0;
        if (!c.hasSpecificDef && !(hasFirst && c.isCollab)) continue;
        if (topScore > 0 && c.score < Math.max(4.5, topScore * 0.42)) continue;
        if (c.score > best.score || (c.score === best.score && best.path && compareCodeUnits(f.path, best.path) < 0)) {
          best = { path: f.path, score: c.score, hasSpecificDef: c.hasSpecificDef };
        }
      }
      if (!best.path || best.score < (chosenPaths.length === 0 ? 3.5 : 4.5)) break;
      if (topScore === 0) topScore = best.score;
      if (best.hasSpecificDef) hasStrongMatch = true;
      registerPick(best.path, chosenPaths.length === 0);
    }
    // Sub-módulo exclusivo minúsculo (<= 2.5 KB, inDegree === 1) em 1 salto do alvo principal
    const tinyHelper = [...exclusiveSubs].filter((t) => !chosenSet.has(t)).sort(compareCodeUnits)[0];
    if (tinyHelper) registerPick(tinyHelper, false);
  }
  if (contextData && typeof contextData === 'object') {
    contextData.hasStrongMatch = hasStrongMatch;
    contextData.lexicalSilence = chosenPaths.length === 0;
  }
  if (chosenPaths.length === 0) return [];

  if (!strictFlagMode && Array.isArray(contextData?.rankedCandidatesOut)) {
    contextData.rankedCandidatesOut.push(...prodFiles.filter((f) => !chosenSet.has(f.path))
      .map((f) => ({ path: f.path, score: evalCand(f.path).score })).filter((x) => x.score >= 2.0)
      .sort((a, b) => b.score - a.score || compareCodeUnits(a.path, b.path)).slice(0, 6).map((x) => x.path));
  }

  const budgetByPath = allocateFileBudgets(chosenPaths, bytesByPath, explicitSet, constHeavySet);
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
