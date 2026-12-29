// Rascunho de contrato autorado pelo sistema (opt-in): reduz carga de
// autoria/reparo do modelo sem remover validação, selo humano ou escopo.
// Fronteira é a declarada no projeto (sourceRoots): src/ só é alvo se
// declarado. Fora da fronteira, excesso ou ambiguidade falham fechado
// pedindo edits/ask_user — nunca aceitação cega de escopo errado.
const HIGH_RISK_PATTERNS = [
  /\b(auth|autentica\w*|autoriza\w*|session|sess[aã]o|cookie|admin\w*|senha|password|secret|segredo|chave privada|private key|api key|token|credential|credencial|permission|permiss[aã]o|rbac|acl)\b/iu,
  /\b(pagamento|payment|billing|cobran[cç]a|charge|refund|reembolso)\b/iu,
  /\b(delete|deletar|apagar|excluir|remover)\b[^.]{0,40}\b(usu[aá]rio|user|dados|data|conta|account|registro|record)/iu,
  /\b(migration|migra[cç][aã]o|migrar|drop table|truncate|irrevers[ií]vel|irreversible)\b/iu,
  /\b(produ[cç][aã]o|production|deploy|publicar em prod)\b/iu,
  /\b(criptograf\w*|encrypt\w*|decrypt\w*|hash de senha|passwordhash)\b/iu,
];
const AMBIGUOUS = /\b(talvez|n[aã]o sei|de alguma forma|somehow|melhor poss[ií]vel|etc\.?|e assim por diante|decida voc[eê]|fica a seu crit[eé]rio|otimize|melhore|improve|optimize)\b/iu;
const PATH_RE = /(?:^|[\s`'"(])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+|README(?:\.[A-Za-z]+)?|CHANGELOG(?:\.[A-Za-z]+)?|package\.json|tsconfig(?:\.[A-Za-z]+)?\.json|\.env(?:\.[A-Za-z]+)?)/gu;
const MAX_CLAUSES = 12;
const MAX_FILES = 12;

function oneLine(value, max = 260) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trim()}…` : text;
}
function clausesOf(demand) {
  const text = oneLine(demand, 8000);
  const numbered = [...text.matchAll(/(?:^|;\s*|\s)\((\d+)\)\s*/gu)];
  let raw;
  if (numbered.length >= 2) {
    raw = numbered.map((m, i) => {
      const start = m.index + m[0].length;
      const end = i + 1 < numbered.length ? (numbered[i + 1]?.index ?? text.length) : text.length;
      return text.slice(start, end).replace(/[;.]\s*$/u, '');
    });
  } else {
    raw = text.split(/(?:(?<=[.!?])\s+|;\s+|\s+-\s+)/u);
  }
  const all = raw.map((s) => s.trim()).filter(Boolean);
  return {
    clauses: all.slice(0, MAX_CLAUSES).map((s) => oneLine(s, 300)),
    dropped: Math.max(0, all.length - MAX_CLAUSES),
    truncated: all.some((s) => s.length > 300),
  };
}
function pathsIn(text) {
  return [...new Set([...String(text ?? '').matchAll(PATH_RE)]
    .map((m) => (m[1] ?? '').replace(/[.,;:!?]+$/u, '').replace(/^\.\//u, ''))
    .filter((p) => p && !p.includes('..') && !p.startsWith('/')))];
}
function kindOf(clause) {
  if (/(lan[cç]ar|rejeit|inv[aá]lid|erro|error|null|false|recuse|imposs[ií]vel|omitid)/iu.test(clause)) return 'failure';
  if (/(exatamente|limite|teto|fronteira|boundary|>=|<=|fora de|intervalo|singular|plural|vazi)/iu.test(clause)) return 'boundary';
  if (/(preserve|preservar|nunca|sem alterar|sem mutar|at[oô]mic|invariant|sem expor|n[aã]o podem)/iu.test(clause)) return 'invariant';
  return 'main';
}
function titleOf(clause, index) {
  const words = clause.replace(/[`*_#]/gu, '').split(/\s+/u).filter(Boolean).slice(0, 7).join(' ');
  return oneLine(`clausula ${index + 1} ${words}`, 90);
}
function insideRoots(path, roots) {
  return roots.some((root) => root === '.'
    ? !['.git', '.harness', 'node_modules'].includes(path.split('/')[0])
    : path === root || path.startsWith(`${root}/`));
}
function isProtected(path, protectedPaths) {
  return protectedPaths.some((entry) => entry.endsWith('/')
    ? path === entry.slice(0, -1) || path.startsWith(entry)
    : path === entry);
}
const isTest = (p) => /\.(?:test|spec)\.[A-Za-z0-9]+$/u.test(p) || /(?:^|\/)test_[^/]+\.py$/u.test(p);

function inferredPaths(demand, existingPaths) {
  const inferred = [];
  if (/\breadme\b/iu.test(demand)) inferred.push(...existingPaths.filter((p) => /^README(\.|$)/u.test(p)));
  if (/\b(documente|documenta[cç][aã]o|docs?)\b/iu.test(demand)) {
    inferred.push(...existingPaths.filter((p) => p.startsWith('docs/') && /\.(md|mdx|txt)$/u.test(p)));
  }
  if (/\b(configura[cç][aã]o|config)\b/iu.test(demand)) {
    inferred.push(...existingPaths.filter((p) => /(?:^|\/)(?:[^/]*config[^/]*\.(?:json|ya?ml|toml|mjs|cjs|js|ts)|package\.json|tsconfig[^/]*\.json)$/u.test(p)));
  }
  if (/(ponto de entrada|entry ?point|exporte|exportar)/iu.test(demand)) {
    inferred.push(...existingPaths.filter((p) => /(?:^|\/)index\.[A-Za-z]+$/u.test(p)));
  }
  return inferred;
}

function draftIssues({ authorizedFiles, roots, dropped, truncated, ambiguous }) {
  const issues = [];
  if (authorizedFiles.length === 0) {
    issues.push({ code: 'DRAFT_NO_FILES', detail: `Nenhum arquivo dentro do alvo (${roots.join(', ')}) identificado; edite authorizedFiles explicitamente.` });
  }
  if (authorizedFiles.length > MAX_FILES) {
    issues.push({ code: 'DRAFT_TOO_MANY_FILES', detail: `${authorizedFiles.length} arquivos candidatos (> ${MAX_FILES}); edite authorizedFiles para a lista exata.` });
  }
  if (dropped > 0 || truncated) {
    issues.push({ code: 'DRAFT_CLAUSES_INCOMPLETE', detail: `Demanda longa: ${dropped} clausula(s) alem de ${MAX_CLAUSES}${truncated ? ' e clausula truncada' : ''}; edite scope/scenarios cobrindo a demanda verbatim inteira.` });
  }
  if (ambiguous) {
    issues.push({ code: 'DRAFT_AMBIGUOUS', detail: 'Demanda com marcador de ambiguidade material: use ask_user, nao acceptDraft.' });
  }
  return issues;
}

/**
 * @param {{demand:string, briefText?:string|null, existingPaths?:string[],
 *   sourceRoots?:string[], protectedPaths?:string[]}} input
 * @returns {{draft:any, issues:{code:string,detail:string}[],
 *   requiresEdit:boolean, ambiguous:boolean}}
 */
export function analyzeSystemContractDraft({ demand, briefText = null, existingPaths = [], sourceRoots = ['src'], protectedPaths = [] }) {
  const roots = sourceRoots?.length ? sourceRoots : ['src'];
  const existing = new Set(existingPaths);
  const issues = [];
  const explicit = pathsIn(demand).map((p) => (/^(README|CHANGELOG)$/u.test(p)
    ? existingPaths.find((e) => new RegExp(`^${p}\\.`, 'u').test(e)) ?? p
    : p));
  const briefPaths = pathsIn(briefText).filter((p) => existing.has(p)
    && !/(?:^|\/)(?:package\.json|package-lock\.json|tsconfig[^/]*\.json)$/u.test(p));
  const inferred = inferredPaths(demand, existingPaths);
  const wanted = [...new Set([...explicit, ...inferred, ...briefPaths])];
  const blockingOutside = [...new Set([...explicit, ...inferred])]
    .filter((p) => !insideRoots(p, roots) || isProtected(p, protectedPaths));
  if (blockingOutside.length) {
    issues.push({
      code: 'DRAFT_OUTSIDE_TARGET',
      detail: `Demanda pede ${blockingOutside.join(', ')} fora do alvo declarado (${roots.join(', ')}). Edite authorizedFiles para dentro do alvo ou humano amplia sourceRoots; nao aceite cego.`,
    });
  }
  const inBoundary = wanted.filter((p) => insideRoots(p, roots) && !isProtected(p, protectedPaths));
  const nonTests = inBoundary.filter((p) => !isTest(p));
  const companions = existingPaths.filter((p) => isTest(p) && insideRoots(p, roots)
    && nonTests.some((f) => p.startsWith(f.replace(/\.[^.]+$/u, ''))));
  const authorizedFiles = [...new Set([...nonTests, ...inBoundary.filter(isTest), ...companions])];
  const { clauses, dropped, truncated } = clausesOf(demand);
  const ambiguous = AMBIGUOUS.test(demand);
  issues.push(...draftIssues({ authorizedFiles, roots, dropped, truncated, ambiguous }));
  const safeClauses = clauses.length >= 2 ? clauses : [oneLine(demand, 300), 'Preservar comportamento fora da demanda e testes existentes.'];
  const draft = {
    authorizedFiles: authorizedFiles.slice(0, MAX_FILES),
    scope: safeClauses,
    outOfScope: ['Arquivos fora de authorizedFiles e comportamento nao descrito na demanda verbatim.'],
    decisions: [
      'Rascunho do sistema a partir da demanda verbatim, brief e alvo declarado; modelo aceita ou edita apenas deltas materiais.',
      'Literais, codigos de erro, ordem de validacao e limites da demanda vencem formato analogo do repo.',
      'Risco normal salvo sinal de alto risco ou elevacao deterministica do verificador.',
    ],
    scenarios: safeClauses.map((clause, i) => [
      kindOf(clause), titleOf(clause, i),
      `clausula ${i + 1} da demanda verbatim`,
      'executar o comportamento descrito na clausula', clause,
    ]),
  };
  const riskText = `${demand}\n${authorizedFiles.join('\n')}`;
  if (HIGH_RISK_PATTERNS.some((re) => re.test(riskText))) draft.risk = 'high';
  return { draft, issues, requiresEdit: issues.some((i) => i.code !== 'DRAFT_AMBIGUOUS'), ambiguous };
}

export function buildSystemContractDraft(input) {
  return analyzeSystemContractDraft(input).draft;
}

export function applyDraftEdits(draft, edits) {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) return { ...draft };
  const out = { ...draft };
  for (const key of ['authorizedFiles', 'scope', 'outOfScope', 'decisions', 'scenarios', 'risk']) {
    if (edits[key] !== undefined) out[key] = edits[key];
  }
  return out;
}
