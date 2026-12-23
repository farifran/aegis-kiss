import { escapeRegex } from './canonical_json.mjs';

/** @typedef {{ id?: string, title?: string, given?: string, when?: string, then?: string }} ScenarioSpec */
/** @typedef {{ file: string, title: string }} ScenarioEntry */

/**
 * Compila uma vez por id; match e strip compartilham os mesmos regex
 * (sem flag g, reuso não carrega lastIndex). Fronteiras inalteradas.
 * @param {string} id
 */
function compileScenarioIdMatchers(id) {
  const canonical = new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(id)}(?![A-Za-z0-9-]|_\\d)`, 'u');
  const underscoreId = id.replaceAll('-', '_');
  const underscore = underscoreId === id
    ? null
    : new RegExp(`(?<![A-Za-z0-9-])${escapeRegex(underscoreId)}(?![A-Za-z0-9-]|_\\d)`, 'iu');
  return { canonical, underscore };
}

/**
 * @param {string} title
 * @param {ReturnType<typeof compileScenarioIdMatchers>} matchers
 */
function matchesScenarioId(title, matchers) {
  if (matchers.canonical.test(title)) return true;
  return matchers.underscore ? matchers.underscore.test(title) : false;
}

/** @param {string} text */
function normalizeTitleText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Remove do título do teste o ID do cenário e normaliza o restante para comparação exata.
 * @param {string} title
 * @param {ReturnType<typeof compileScenarioIdMatchers>} matchers
 */
function stripScenarioId(title, matchers) {
  if (matchers.canonical.test(title)) return title.replace(matchers.canonical, ' ');
  return matchers.underscore ? title.replace(matchers.underscore, ' ') : title;
}

/** @param {any} contractData */
function resolveScenarioSpecs(contractData) {
  /** @type {Map<string, ScenarioSpec>} */
  const specs = new Map();
  for (const spec of Array.isArray(contractData?.scenarios) ? contractData.scenarios : []) {
    if (spec && typeof spec.id === 'string') specs.set(spec.id.toUpperCase(), spec);
  }
  return specs;
}

/**
 * @param {Array<string | { file?: string, title?: string }>} entries
 * @param {string[]} titles
 * @returns {ScenarioEntry[]}
 */
function normalizeScenarioEntries(entries = [], titles = []) {
  const raw = entries.length > 0 ? entries : titles;
  return raw.map((entry) => {
    if (typeof entry === 'string') return { file: '', title: entry };
    const object = entry && typeof entry === 'object' ? entry : {};
    return {
      file: typeof object.file === 'string' ? object.file : '',
      title: typeof object.title === 'string' ? object.title : '',
    };
  });
}

/**
 * @param {ScenarioEntry[]} entries
 * @param {ReturnType<typeof compileScenarioIdMatchers>} matchers
 */
function findIdCandidates(entries, matchers) {
  return entries
    .map((entry, idx) => ({ entry, idx }))
    .filter((candidate) => matchesScenarioId(candidate.entry.title, matchers));
}

/**
 * @param {Array<{ entry: ScenarioEntry, idx: number }>} candidates
 * @param {ReturnType<typeof compileScenarioIdMatchers>} matchers
 * @param {string} titleKey
 */
function hasExactScenarioTitle(candidates, matchers, titleKey) {
  if (!titleKey) return [];
  return candidates.filter((candidate) => normalizeTitleText(stripScenarioId(candidate.entry.title, matchers)) === titleKey);
}

/**
 * @param {ReturnType<typeof compileScenarioIdMatchers>} matchers
 * @param {Array<{ entry: ScenarioEntry, idx: number }>} candidates
 * @param {ScenarioSpec | undefined} spec
 */
function chooseScenarioCandidate(matchers, candidates, spec) {
  if (candidates.length === 0) return { kind: /** @type {const} */ ('missing') };
  const first = candidates[0];
  if (candidates.length === 1 && first) return { kind: /** @type {const} */ ('chosen'), candidate: first };
  const titleKey = normalizeTitleText(spec?.title ?? '');
  const exact = hasExactScenarioTitle(candidates, matchers, titleKey);
  if (exact.length === 1 && exact[0]) return { kind: /** @type {const} */ ('chosen'), candidate: exact[0] };
  return {
    kind: /** @type {const} */ ('ambiguous'),
    titles: candidates.slice(0, 5).map((candidate) => `${candidate.entry.file ? `${candidate.entry.file}: ` : ''}${candidate.entry.title}`),
  };
}

/**
 * @param {{ scenarioIds: string[], entries: Array<string | { file?: string, title?: string }>, contractData?: any }} options
 */
function selectScenarioEntries({ scenarioIds, entries, contractData = null }) {
  const normalizedEntries = normalizeScenarioEntries(entries);
  const specs = resolveScenarioSpecs(contractData);
  /** @type {Map<string, ScenarioEntry>} */
  const matched = new Map();
  /** @type {Set<number>} */
  const used = new Set();
  /** @type {Array<{ id: string, titles: string[] }>} */
  const ambiguous = [];
  for (const id of scenarioIds) {
    const matchers = compileScenarioIdMatchers(id);
    const choice = chooseScenarioCandidate(matchers, findIdCandidates(normalizedEntries, matchers), specs.get(id.toUpperCase()));
    if (choice.kind === 'missing') return { ok: /** @type {const} */ (false), kind: 'missing' };
    if (choice.kind === 'ambiguous') {
      ambiguous.push({ id, titles: choice.titles ?? [] });
      continue;
    }
    const chosen = choice.candidate;
    if (!chosen || used.has(chosen.idx)) return { ok: /** @type {const} */ (false), kind: 'conflict' };
    used.add(chosen.idx);
    matched.set(id, chosen.entry);
  }
  if (ambiguous.length > 0) return { ok: /** @type {const} */ (false), kind: 'ambiguous', ambiguous };
  return { ok: /** @type {const} */ (true), matched };
}

/**
 * @param {{ kind: string, ambiguous?: Array<{ id: string, titles: string[] }> }} result
 * @param {string[]} scenarioIds
 */
function describeDistinctFailure(result, scenarioIds) {
  if (result.kind === 'ambiguous' && Array.isArray(result.ambiguous)) {
    const detail = result.ambiguous.map((item) => `${item.id} (${item.titles.join(' | ')})`).join('; ');
    return `Cenário(s) AC-* com títulos homônimos sem correspondência exata ao título do contrato: ${detail}.`;
  }
  return `Cada cenário AC-* do contrato exige um caso de teste folha distinto (${scenarioIds.join(', ')}).`;
}

/**
 * @param {{
 *   contractData?: any,
 *   scenarios: number,
 *   scenarioIds: string[],
 *   entries?: Array<string | { file?: string, title?: string }>,
 *   titles?: string[],
 *   contextLabel: string,
 *   target: string[],
 *   enforceDistinct?: boolean,
 * }} options
 */
export function checkScenarioCoverage(options) {
  const { contractData, scenarios, scenarioIds, entries, titles, contextLabel, target, enforceDistinct = true } = options;
  const normalizedEntries = normalizeScenarioEntries(entries, titles);
  if (scenarios > 0 && normalizedEntries.length < scenarios) {
    target.push(`contrato define ${scenarios} cenário(s), mas apenas ${normalizedEntries.length} caso(s) folha ${contextLabel}`);
  }
  if (scenarioIds.length === 0) return;
  const missing = scenarioIds.filter((id) => {
    const matchers = compileScenarioIdMatchers(id);
    return !normalizedEntries.some((entry) => matchesScenarioId(entry.title, matchers));
  });
  if (missing.length > 0) {
    const specs = resolveScenarioSpecs(contractData);
    const expected = missing.map((id) => {
      const title = specs.get(id.toUpperCase())?.title;
      return title ? `"${id} ${title}"` : id;
    });
    target.push(`Cenários do contrato ausentes nos títulos folha ${contextLabel}: ${missing.join(', ')}. Nomeie cada teste folha exatamente: ${expected.join('; ')}`);
    return;
  }
  if (!enforceDistinct) return;
  const result = selectScenarioEntries({ scenarioIds, entries: normalizedEntries, contractData });
  if (!result.ok) target.push(describeDistinctFailure(result, scenarioIds));
}

/**
 * @param {{ contractData?: any, scenarioIds: string[], entries: Array<string | { file?: string, title?: string }> }} options
 */
/**
 * Âncoras de um cenário failure: identificadores camelCase citados no
 * given/then (nomes de campo/API da demanda, ex.: `monthlyLogs`,
 * `exportedAt`). Prosa comum e constantes não entram.
 * @param {ScenarioSpec & { kind?: string }} spec
 * @returns {string[]}
 */
function failureScenarioAnchors(spec) {
  const anchors = new Set();
  for (const field of [spec.given, spec.then]) {
    for (const token of String(field ?? '').match(/[A-Za-z_$][A-Za-z0-9_$]*/gu) ?? []) {
      if (/[a-z][A-Z]/u.test(token)) anchors.add(token);
    }
  }
  return [...anchors];
}

/** Remove comentários e literais de string/template (aproximação léxica). @param {string} text */
function stripNonCode(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, ' ')
    .replace(/\/\/[^\n]*/gu, ' ')
    .replace(/'(?:\\.|[^'\\])*'/gu, ' ')
    .replace(/"(?:\\.|[^"\\])*"/gu, ' ')
    .replace(/`(?:\\.|[^`\\])*`/gu, ' ');
}

/**
 * Trecho do arquivo de teste do caso folha `id`: do início da linha que
 * cita o id até o início da linha do próximo AC-* (ou EOF).
 * @param {string} text @param {string} id
 * @returns {string | null}
 */
function scenarioTestSegment(text, id) {
  const idx = text.indexOf(id);
  if (idx < 0) return null;
  const start = text.lastIndexOf('\n', idx) + 1;
  const rest = text.slice(idx + id.length);
  const next = /AC-\d+/u.exec(rest);
  const end = next ? text.lastIndexOf('\n', idx + id.length + next.index) + 1 : text.length;
  return text.slice(start, end > start ? end : text.length);
}

/** @param {string} code @param {string} anchor */
function hasAnchorAsCode(code, anchor) {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(anchor)}(?![A-Za-z0-9_$])`, 'u').test(code);
}

/**
 * Assinaturas exportadas citadas em decisions: `export function nome`,
 * `export const nome`, `export interface Nome` etc. e chamada-assinatura
 * `nomeCamelCase(...)`/`NomePascalCase(...)`. Verbos comuns em prosa com
 * parênteses não entram: exige camelCase/PascalCase com minúscula interna.
 * @param {any} contractData
 * @returns {string[]}
 */
function decisionExportedSignatures(contractData) {
  const names = new Set();
  const decisions = Array.isArray(contractData?.decisions) ? contractData.decisions : [];
  for (const decision of decisions) {
    const text = String(decision ?? '');
    for (const match of text.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+function|function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu)) {
      if (match[1]) names.add(match[1]);
    }
    for (const match of text.matchAll(/(?<![A-Za-z0-9_$.])([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gu)) {
      const name = match[1];
      if (name && /[a-z][A-Z]/u.test(name)) names.add(name);
    }
  }
  return [...names];
}

/** @param {string} code @param {string} name */
function hasExportedDeclaration(code, name) {
  const escaped = escapeRegex(name);
  const patterns = [
    new RegExp(`\\bexport\\s+(?:default\\s+)?(?:async\\s+function|function|const|let|var|class|interface|type|enum|abstract\\s+class)\\s+${escaped}(?![A-Za-z0-9_$])`, 'u'),
    new RegExp(`\\bexport\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}`, 'u'),
    new RegExp(`^\\s*(?:async\\s+)?def\\s+${escaped}\\s*\\(`, 'mu'),
    new RegExp(`^\\s*class\\s+${escaped}\\b`, 'mu'),
  ];
  return patterns.some((pattern) => pattern.test(code));
}

/**
 * Um cenário failure só está coberto se o teste folha correspondente
 * exercita, como código, os identificadores camelCase que o cenário cita,
 * E a implementação alterada também os usa como código. Sem isto,
 * implementação e teste podem co-adaptar-se a um formato interno
 * existente (ex.: `monthlyLogsSerialized`) e o close selar verde sem nunca
 * tocar o campo da demanda (`monthlyLogs`); menção em título/label/comentário
 * não conta, nem remendo só no teste. Assinatura exportada citada em
 * decisions precisa existir como declaração exportada na implementação
 * alterada. Cenário sem trecho localizável é problema do gate de cobertura;
 * sem arquivo de produto alterado, a âncora de implementação não se aplica.
 */
/** @param {{ spec: ScenarioSpec & { kind?: string, id: string }, testTexts: string[], productCode: string | null, target: string[] }} options */
function checkFailureScenarioAnchor({ spec, testTexts, productCode, target }) {
  const anchors = failureScenarioAnchors(spec);
  if (anchors.length === 0) return;
  const segment = testTexts.map((text) => scenarioTestSegment(text, spec.id)).find((s) => s !== null);
  if (segment !== undefined) {
    const missing = anchors.filter((anchor) => !hasAnchorAsCode(stripNonCode(segment), anchor));
    if (missing.length > 0) {
      target.push(`Cenário failure ${spec.id}: identificador(es) citado(s) no cenário ausente(s) como código no teste ${spec.id}: ${missing.join(', ')}. Exercite nesse teste os nomes exatos de campo/API do cenário/demanda, sem substituir pelo formato interno existente; menção em título, label ou comentário não conta.`);
    }
  }
  if (productCode !== null) {
    const missingImpl = anchors.filter((anchor) => !hasAnchorAsCode(productCode, anchor));
    if (missingImpl.length > 0) {
      target.push(`Cenário failure ${spec.id}: identificador(es) citado(s) no cenário ausente(s) como código na implementação alterada: ${missingImpl.join(', ')}. A implementação deve ler/validar os nomes exatos de campo/API do cenário/demanda, sem substituir pelo formato interno existente; menção em comentário ou string não conta.`);
    }
  }
}

/** @param {{ contractData?: any, testTexts: string[], productTexts?: string[], target: string[] }} options */
export function checkFailureScenarioAnchors({ contractData, testTexts, productTexts = [], target }) {
  const productCode = productTexts.length > 0 ? stripNonCode(productTexts.join('\n')) : null;
  const specs = Array.isArray(contractData?.scenarios) ? contractData.scenarios : [];
  for (const spec of specs) {
    if (!spec || spec.kind !== 'failure' || typeof spec.id !== 'string') continue;
    checkFailureScenarioAnchor({ spec, testTexts, productCode, target });
  }
  if (productCode !== null) {
    const missingExports = decisionExportedSignatures(contractData)
      .filter((name) => !hasExportedDeclaration(productCode, name));
    if (missingExports.length > 0) {
      target.push(`Assinatura(s) exportada(s) citada(s) em decisions ausente(s) como declaração exportada na implementação alterada: ${missingExports.join(', ')}. Exporte exatamente esse(s) nome(s) (export function/const/interface/type/class ou export { ... }), sem renomear para o formato interno existente.`);
    }
  }
}

export function buildScenarioTrace({ contractData = null, scenarioIds, entries }) {
  const result = selectScenarioEntries({ scenarioIds, entries, contractData });
  if (!result.ok) return [];
  return scenarioIds.map((id) => {
    const entry = result.matched.get(id);
    if (!entry) return { id, status: 'passed', file: '', title: '' };
    return { id, status: 'passed', file: entry.file, title: entry.title };
  });
}
