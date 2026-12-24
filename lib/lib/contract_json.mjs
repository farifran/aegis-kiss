import { canonicalDigest, compareCodeUnits, isPlainObject } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { CONTRACT_SEMANTICS_SCHEMA, buildContractDiagnostic } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';

const CONTRACT_JSON_FILE_NAME = 'contract.json';

/**
 * Template de autoria (decision.json), fonte única para brief e next.
 * Ordem = pensamento (arquivos→scope→outOfScope→decisions→cenários),
 * risco omitido = normal (só `risk:"high"` escala, nunca ancora para
 * baixo) e cenário tipado [kind, title, given, when, then] com kind
 * main|failure|boundary|invariant — `invariant` é a saída legítima em
 * refactor, sem erro inventado. É a única forma aceita: contract.json
 * grava exatamente esta forma.
 */
export function buildDecisionTemplate() {
  return {
    authorizedFiles: ['src/atual.ts', 'src/novo.ts:novo'],
    scope: ['<demanda reescrita: nomes/erros/valores exatos>'],
    outOfScope: ['<não mexer>'],
    decisions: ['<decisão>', '<rollback/métrica/invariante>'],
    scenarios: [
      ['main', '<fluxo>', '<dado literal da demanda>', '<quando>', '<resultado literal exato>'],
      ['failure|boundary|invariant', '<limite>', '<estado>', '<quando>', '<erro/resultado literal exato>'],
    ],
  };
}

const SCENARIO_KINDS = Object.freeze(['main', 'failure', 'boundary', 'invariant']);

const requiredRootKeys = ['authorizedFiles', 'scope', 'scenarios'];
const allowedRootKeys = new Set(['scope', 'authorizedFiles', 'outOfScope', 'decisions', 'risk', 'tier', 'scenarios']);

/** Teto de linhas alteradas (inserções+remoções) do arquivo autorizado Tier S. */
const TIER_S_MAX_CHANGED_LINES = 100;
// Tier S: só código JS/TS ou docs dentro da fronteira; config/manifesto/teste/
// governança nunca são "triviais" (blast radius ou enfraquecimento de prova).
const tierSEligiblePathPattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|md|mdx|txt|rst)$/iu;
const tierSTestPathPattern = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/iu;
const tierSGovernancePathPattern = /(?:^|\/)(?:ARCHITECTURE\.md|AGENTS\.md)$|^\.harness\//iu;
const riskDeclarationLinePattern = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:risco|risk)\s*:/iu;
const multiLinePattern = /[\r\n]/u;

function escapePointerSegment(value) {
  return String(value).replaceAll('~', '~0').replaceAll('/', '~1');
}

function pointerFor(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return '/';
  return `/${segments.map(escapePointerSegment).join('/')}`;
}

function revalidateHintForPointer(pointer) {
  return `Corrija o campo ${pointer} no decision JSON e reenvie pela ação projetada de ${aegisCommand} observe via act.`;
}

function makeJsonDiagnostic(code, pointer, message) {
  return buildContractDiagnostic(code, {
    message: `${message} (campo: ${pointer})`,
    action: revalidateHintForPointer(pointer),
    evidence: /** @type {any} */ ({ field: pointer, source: CONTRACT_JSON_FILE_NAME }),
  });
}

function pushInvalid(diagnostics, pointer, message) {
  diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID', pointer, message));
}

function readTrimmedSingleLineString(value, pointer, diagnostics, label) {
  if (typeof value !== 'string') {
    pushInvalid(diagnostics, pointer, `${label} deve ser string.`);
    return null;
  }
  if (multiLinePattern.test(value)) {
    pushInvalid(diagnostics, pointer, `${label} deve ocupar uma única linha.`);
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    pushInvalid(diagnostics, pointer, `${label} não pode ser vazio.`);
    return null;
  }
  return trimmed;
}

function validateStringArrayEntries({ raw, pointerBase, diagnostics, label, required = false }) {
  if (raw === undefined) {
    if (required) pushInvalid(diagnostics, pointerFor(pointerBase), `${label} é obrigatório.`);
    return [];
  }
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, pointerFor(pointerBase), `${label} deve ser uma lista de strings.`);
    return [];
  }
  const out = [];
  raw.forEach((item, index) => {
    const pointer = pointerFor([...pointerBase, index]);
    const value = readTrimmedSingleLineString(item, pointer, diagnostics, `${label}[${index}]`);
    // Índice original preservado: item inválido filtrado não desloca os demais.
    if (value !== null) out.push({ value, index });
  });
  return out;
}

function validateStringArray(options) {
  return validateStringArrayEntries(options).map((entry) => entry.value);
}


function pushAuthorizedFile({ seen, out, path, isNew, index, pointer, diagnostics }) {
  if (path === null) return;
  if (path.includes('`')) pushInvalid(diagnostics, pointer, 'authorizedFiles não pode conter crase.');
  const normalizedKey = path.replace(/^\.\//u, '').replaceAll('\\', '/');
  if (seen.has(normalizedKey)) {
    pushInvalid(diagnostics, pointer, `Caminho duplicado em authorizedFiles: ${path}.`);
    return;
  }
  seen.set(normalizedKey, index);
  out.push({ path, isNew });
}

function parseDecisionAuthorizedFile(item, index, diagnostics) {
  const pointer = pointerFor(['authorizedFiles', index]);
  const text = item.trim();
  // Normaliza as formas que o modelo naturalmente produz para arquivo novo
  // (medido 2026-12-22: loop em `path [novo]`); a forma canônica gravada é
  // sempre `path:novo` (toDecisionAuthoring), digest inalterado.
  const suffix = /\s*(?::|\[|\()\s*(?:novo|new)\s*(?:\]|\))?$/iu;
  const prefix = /^(?:novo|new)\s*:\s*/iu;
  const isNew = suffix.test(text) || prefix.test(text);
  const rawPath = text.replace(suffix, '').replace(prefix, '');
  return { path: readTrimmedSingleLineString(rawPath, pointer, diagnostics, 'authorizedFiles'), isNew, pointer };
}

function parseDecisionScenario(item, index, diagnostics) {
  const pointer = pointerFor(['scenarios', index]);
  const keys = ['kind', 'title', 'given', 'when', 'then'];
  if (item.length !== keys.length) {
    pushInvalid(diagnostics, pointer, 'Cenário deve ser [kind, title, given, when, then] (kind: main|failure|boundary|invariant).');
    return null;
  }
  const fields = { id: `AC-${index + 1}` };
  let valid = true;
  keys.forEach((key, keyIndex) => {
    const value = readTrimmedSingleLineString(item[keyIndex], pointerFor(['scenarios', index, keyIndex]), diagnostics, `scenarios[${index}][${keyIndex}]`);
    if (value === null) { valid = false; return; }
    if (key === 'kind' && !SCENARIO_KINDS.includes(value)) {
      pushInvalid(diagnostics, pointerFor(['scenarios', index, keyIndex]), `kind inválido em scenarios[${index}]: use main, failure, boundary ou invariant.`);
      valid = false;
      return;
    }
    fields[key] = value;
  });
  return valid ? fields : null;
}

function validateAuthorizedFiles(raw, diagnostics) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/authorizedFiles', 'authorizedFiles deve ser uma lista de strings (sufixo :novo marca arquivo novo).');
    return [];
  }
  if (raw.length === 0) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_EMPTY_FILES', '/authorizedFiles', 'authorizedFiles deve conter ao menos um caminho autorizado.'));
    return [];
  }
  const out = [];
  const seen = new Map();
  raw.forEach((item, index) => {
    const basePointer = pointerFor(['authorizedFiles', index]);
    if (typeof item !== 'string') {
      pushInvalid(diagnostics, basePointer, 'Cada item de authorizedFiles deve ser string (sufixo :novo marca arquivo novo).');
      return;
    }
    const parsed = parseDecisionAuthorizedFile(item, index, diagnostics);
    pushAuthorizedFile({ seen, out, ...parsed, index, diagnostics });
  });
  return out;
}

function validateScenarios(raw, diagnostics, minScenarios = 2) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/scenarios', 'scenarios deve ser uma lista de arrays [kind, title, given, when, then].');
    return [];
  }
  if (raw.length < minScenarios) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INSUFFICIENT_SCENARIOS', '/scenarios', `scenarios deve conter ao menos ${minScenarios} cenário(s) completo(s).`));
  }
  const out = [];
  raw.forEach((item, index) => {
    const basePointer = pointerFor(['scenarios', index]);
    if (!Array.isArray(item)) {
      pushInvalid(diagnostics, basePointer, 'Cada item de scenarios deve ser array [kind, title, given, when, then].');
      return;
    }
    const fields = parseDecisionScenario(item, index, diagnostics);
    if (fields) out.push(fields);
  });
  return out;
}

function validateRootObject(parsed, diagnostics) {
  for (const key of Object.keys(parsed).sort(compareCodeUnits)) {
    if (!allowedRootKeys.has(key)) pushInvalid(diagnostics, pointerFor([key]), `Campo desconhecido na decisão: ${key}.`);
  }
  for (const key of requiredRootKeys) {
    if (!(key in parsed)) pushInvalid(diagnostics, pointerFor([key]), `Campo obrigatório ausente na decisão: ${key}.`);
  }
}

function validateRiskField(parsed, diagnostics) {
  const rawRisk = parsed['risk'];
  if (rawRisk === undefined) return 'normal';
  if (rawRisk === 'high') return rawRisk;
  diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID_RISK', '/risk', 'Risco inválido em /risk: omita para normal ou use "high".'));
  return 'normal';
}

function validateTierField(parsed, diagnostics) {
  const rawTier = parsed['tier'];
  if (rawTier === undefined) return null;
  if (rawTier === 'S') return 'S';
  diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID_TIER', '/tier', 'Tier inválido em /tier: omita para cerimônia padrão ou use "S" (trivial elegível).'));
  return null;
}

function pushTierSIneligible(diagnostics, pointer, message) {
  diagnostics.push(makeJsonDiagnostic('CONTRACT_TIER_S_INELIGIBLE', pointer,
    `Tier S inelegível: ${message} Remova tier:"S" e use a cerimônia padrão (2 cenários) ou reduza o escopo.`));
}

/**
 * Elegibilidade mecânica Tier S (pura, sem FS): a declaração do modelo nunca
 * basta — forma, contagens e caminho têm de provar trivialidade. Selo humano,
 * fronteira de escopo e gate de check permanecem integrais; só a cerimônia
 * de autoria cai (1 arquivo existente, 1 scope, 1 cenário, sem decisions/
 * outOfScope). Sinais de risco do repo (sensível/inferido) são cobrados no
 * verificador; quebra de API e orçamento de diff, no check.
 */
function validateTierSEligibility({ tier, risk, scope, authorizedFiles, outOfScope, decisions, scenarios }, diagnostics) {
  if (tier !== 'S') return;
  const shapeChecks = [
    [risk === 'high', '/risk', 'risco alto não é trivial.'],
    [scope.length !== 1, '/scope', 'scope deve ter exatamente 1 item.'],
    [scenarios.length !== 1, '/scenarios', 'scenarios deve ter exatamente 1 cenário.'],
    [outOfScope.length > 0, '/outOfScope', 'outOfScope deve ser omitido.'],
    [decisions.length > 0, '/decisions', 'decisions deve ser omitido (decisão/quebra de API exige cerimônia padrão).'],
    [authorizedFiles.length !== 1, '/authorizedFiles', 'authorizedFiles deve ter exatamente 1 arquivo.'],
  ];
  for (const [failed, pointer, message] of shapeChecks) {
    if (failed) pushTierSIneligible(diagnostics, pointer, message);
  }
  if (authorizedFiles.length !== 1) return;
  const [file] = authorizedFiles;
  const path = String(file?.path ?? '').replace(/^\.\//u, '').replaceAll('\\', '/');
  const pathChecks = [
    [file?.isNew === true, 'arquivo novo cria superfície; edite arquivo existente.'],
    [tierSTestPathPattern.test(path), 'arquivo de teste isolado pode enfraquecer a prova.'],
    [tierSGovernancePathPattern.test(path), 'governança/harness não é trivial.'],
    [!tierSEligiblePathPattern.test(path), 'só código JS/TS ou docs (.md/.mdx/.txt/.rst) dentro da fronteira.'],
  ];
  for (const [failed, message] of pathChecks) {
    if (failed) pushTierSIneligible(diagnostics, '/authorizedFiles/0', message);
  }
}

/**
 * Orçamento de diff Tier S a partir do packet de delta (numstat vs base):
 * só o arquivo autorizado conta (teste companheiro pode crescer). Packet
 * indisponível/binário com arquivo alterado = fail-closed, nunca passe livre.
 * @param {{ available?: boolean, changedFiles?: Array<{ path: string, insertions: number | null, deletions: number | null }> } | null} packet
 * @param {string} authorizedPath
 * @param {boolean} fileChanged
 */
export function evaluateTierSDiffBudget(packet, authorizedPath, fileChanged) {
  if (!fileChanged) return { ok: true, changedLines: 0, maxChangedLines: TIER_S_MAX_CHANGED_LINES };
  const entry = packet?.available
    ? (packet.changedFiles ?? []).find((item) => item.path === authorizedPath)
    : undefined;
  if (!entry || entry.insertions === null || entry.deletions === null) {
    return { ok: false, changedLines: null, maxChangedLines: TIER_S_MAX_CHANGED_LINES, reason: 'delta indisponível ou binário para o arquivo Tier S' };
  }
  const changedLines = entry.insertions + entry.deletions;
  return {
    ok: changedLines <= TIER_S_MAX_CHANGED_LINES,
    changedLines,
    maxChangedLines: TIER_S_MAX_CHANGED_LINES,
    ...(changedLines > TIER_S_MAX_CHANGED_LINES ? { reason: `${changedLines} linhas alteradas excedem o teto Tier S de ${TIER_S_MAX_CHANGED_LINES}` } : {}),
  };
}

function validateDecisions(raw, diagnostics) {
  const entries = validateStringArrayEntries({ raw, pointerBase: ['decisions'], diagnostics, label: 'decisions' });
  for (const { value, index } of entries) {
    if (riskDeclarationLinePattern.test(value)) {
      pushInvalid(diagnostics, pointerFor(['decisions', index]), 'decisions não pode conter linha de risco; use o campo risk.');
    }
  }
  return entries.map((entry) => entry.value);
}

/**
 * Valida estritamente a única forma de autoria (decision.json e
 * contract.json gravam a mesma forma). Nunca lança exceção.
 * @param {unknown} rawText
 * @returns {{ ok: true, data: any, diagnostics: [] } | { ok: false, data: null, partialData?: any, diagnostics: any[] }}
 */
export function parseContractJson(rawText) {
  const diagnostics = [];
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID', '/', 'contract.json está vazio.'));
    return { ok: false, data: null, diagnostics };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'JSON inválido';
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID', '/', `Sintaxe JSON inválida em contract.json: ${detail}.`));
    return { ok: false, data: null, diagnostics };
  }
  if (!isPlainObject(parsed)) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID', '/', 'contract.json deve ser um objeto JSON.'));
    return { ok: false, data: null, diagnostics };
  }
  validateRootObject(parsed, diagnostics);
  const scope = validateStringArray({ raw: parsed['scope'], pointerBase: ['scope'], diagnostics, label: 'scope', required: true });
  if (Array.isArray(parsed['scope']) && parsed['scope'].length === 0) pushInvalid(diagnostics, '/scope', 'scope deve conter ao menos um item.');
  const authorizedFiles = validateAuthorizedFiles(parsed['authorizedFiles'], diagnostics);
  const outOfScope = validateStringArray({ raw: parsed['outOfScope'], pointerBase: ['outOfScope'], diagnostics, label: 'outOfScope' });
  const decisions = validateDecisions(parsed['decisions'], diagnostics);
  const risk = validateRiskField(parsed, diagnostics);
  const tier = validateTierField(parsed, diagnostics);
  const scenarios = validateScenarios(parsed['scenarios'], diagnostics, tier === 'S' ? 1 : 2);
  validateTierSEligibility({ tier, risk, scope, authorizedFiles, outOfScope, decisions, scenarios }, diagnostics);
  if (diagnostics.length > 0) return { ok: false, data: null, partialData: { schema: CONTRACT_SEMANTICS_SCHEMA, scope, authorizedFiles, outOfScope, decisions, risk, ...(tier === 'S' ? { tier } : {}), scenarios }, diagnostics };
  return {
    ok: true,
    data: { schema: CONTRACT_SEMANTICS_SCHEMA, scope, authorizedFiles, outOfScope, decisions, risk, ...(tier === 'S' ? { tier } : {}), scenarios },
    diagnostics: [],
  };
}

function compareScenarios(left, right) {
  return compareCodeUnits(left.scenario.id, right.scenario.id)
    || compareCodeUnits(left.scenario.title, right.scenario.title)
    || compareCodeUnits(left.scenario.given, right.scenario.given)
    || compareCodeUnits(left.scenario.when, right.scenario.when)
    || compareCodeUnits(left.scenario.then, right.scenario.then);
}

function normalizeSemanticText(raw) {
  return String(raw ?? '')
    .replace(/\s*\(\s*`?L\d+(?:-L\d+)?`?\s*\)/gu, '')
    .replace(/([A-Za-z0-9_./-]+):L\d+(?:-L\d+)?\b/gu, '$1')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/u, '')
    .replace(/\*\*/gu, '')
    .replace(/`/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function semanticTextList(items) {
  return (Array.isArray(items) ? items : []).map(normalizeSemanticText).filter(Boolean);
}

/**
 * Projeção semântica derivada só dos dados internos (nunca do render
 * Markdown). Ordenações espelham o render determinístico.
 * @param {any} data dados internos de parseContractJson
 */
export function contractSemantics(data) {
  const safe = /** @type {any} */ (isPlainObject(data) ? data : {});
  const authorizedFiles = (Array.isArray(safe.authorizedFiles) ? safe.authorizedFiles : [])
    .map((file) => ({
      path: String(file?.path ?? '').replace(/^\.\//u, '').replaceAll('\\', '/'),
      isNew: file?.isNew === true,
    }))
    .filter((file) => file.path.length > 0)
    .sort((a, b) => compareCodeUnits(a.path, b.path));
  const outOfScope = [...new Set(semanticTextList(safe.outOfScope)
    .map((item) => item.replace(/^(?:fora do escopo|out of scope)\s*:\s*/iu, '').trim())
    .filter(Boolean))].sort(compareCodeUnits);
  const scenarios = (Array.isArray(safe.scenarios) ? safe.scenarios : [])
    .map((scenario) => ({
      kind: SCENARIO_KINDS.includes(scenario?.kind) ? scenario.kind : 'main',
      id: String(scenario?.id ?? '').toUpperCase(),
      title: normalizeSemanticText(scenario?.title),
      given: normalizeSemanticText(scenario?.given),
      when: normalizeSemanticText(scenario?.when),
      then: normalizeSemanticText(scenario?.then),
    }))
    .sort((a, b) => compareCodeUnits(a.id, b.id)
      || compareCodeUnits(a.title, b.title)
      || compareCodeUnits(a.given, b.given)
      || compareCodeUnits(a.when, b.when)
      || compareCodeUnits(a.then, b.then));
  return {
    schema: CONTRACT_SEMANTICS_SCHEMA,
    scope: semanticTextList(safe.scope),
    authorizedFiles,
    outOfScope,
    decisions: semanticTextList(safe.decisions),
    risk: safe.risk === 'high' ? 'high' : 'normal',
    // Tier só entra na semântica/digest quando S: contratos padrão mantêm
    // digest e selos existentes; Tier S fica ancorado no selo humano.
    ...(safe.tier === 'S' ? { tier: 'S' } : {}),
    scenarios,
  };
}

/** @param {any} data */
export function computeContractSemanticDigest(data) {
  return canonicalDigest(contractSemantics(data));
}

/**
 * Campos de texto do contrato com JSON pointer, para validações textuais
 * (marcadores pendentes, regras [hard], referências a arquivos/símbolos)
 * sem re-parsear o render Markdown.
 * @param {any} data
 * @returns {Array<{ field: string, text: string, outOfScope: boolean, authorizedFile: boolean }>}
 */
export function contractTextFields(data) {
  const safe = /** @type {any} */ (isPlainObject(data) ? data : {});
  const fields = [];
  const push = (field, text, extra = {}) => {
    if (typeof text === 'string') fields.push({ field, text, outOfScope: false, authorizedFile: false, ...extra });
  };
  (safe.scope ?? []).forEach((item, i) => push(pointerFor(['scope', i]), item));
  (safe.authorizedFiles ?? []).forEach((file, i) => push(pointerFor(['authorizedFiles', i]), file?.path, { authorizedFile: true }));
  (safe.outOfScope ?? []).forEach((item, i) => push(pointerFor(['outOfScope', i]), item, { outOfScope: true }));
  (safe.decisions ?? []).forEach((item, i) => push(pointerFor(['decisions', i]), item));
  (safe.scenarios ?? []).forEach((scenario, i) => {
    for (const key of ['title', 'given', 'when', 'then']) push(pointerFor(['scenarios', i, key]), scenario?.[key]);
  });
  return fields;
}

/**
 * Renderiza o contrato em Markdown determinístico, somente leitura:
 * evidência para o selo humano, nunca fonte nem entrada de parser.
 * @param {any} data
 * @returns {string}
 */
export function renderContractMarkdown(data) {
  const lines = [];
  const add = (line) => { lines.push(line); };
  add(`<!-- Gerado a partir de ${CONTRACT_JSON_FILE_NAME} — somente leitura; não edite como fonte. -->`);
  add('');
  add('# Contrato');
  add('');
  add('## Escopo');
  data.scope.forEach((item) => add(`- ${item}`));
  add('');
  add('## Arquivos');
  [...data.authorizedFiles]
    .sort((left, right) => compareCodeUnits(left.path, right.path))
    .forEach((file) => add(`- \`${file.path}\`${file.isNew ? ' [novo]' : ''}`));
  add('');
  if (data.outOfScope.length > 0) {
    add('## Fora do escopo');
    [...data.outOfScope].sort(compareCodeUnits).forEach((item) => add(`- ${item}`));
    add('');
  }
  add('## Decisões');
  add(`- Risco: ${data.risk === 'high' ? 'alto' : 'normal'}`);
  if (data.tier === 'S') add('- Tier: S (cerimônia reduzida elegível; selo humano, escopo e check integrais)');
  data.decisions.forEach((item) => add(`- ${item}`));
  add('');
  add('## Casos de prova');
  data.scenarios
    .map((scenario, index) => ({ scenario, index }))
    .sort(compareScenarios)
    .forEach(({ scenario }, sortedIndex) => {
      if (sortedIndex > 0) add('');
      add(`### ${scenario.id} [${scenario.kind}]: ${scenario.title}`);
      add(`- Dado: ${scenario.given}`);
      add(`- Quando: ${scenario.when}`);
      add(`- Então: ${scenario.then}`);
    });
  return `${lines.join('\n')}\n`;
}

/**
 * @param {string} contractPath
 * @returns {string | null}
 */
function resolveContractJsonPath(contractPath) {
  if (typeof contractPath !== 'string' || contractPath.length === 0) return null;
  if (contractPath.endsWith('.json')) return contractPath;
  if (contractPath.endsWith('.md')) return contractPath.replace(/\.md$/u, '.json');
  return null;
}

function missingContractJsonSource(contractPath, jsonPath, { repositoryRoot, maxBytes }) {
  if (typeof contractPath === 'string' && contractPath.endsWith('.md')) {
    const mdRead = readSafeUtf8Text(contractPath, { repositoryRoot, maxBytes });
    if (mdRead.status === 'OK') return { status: 'MD_ONLY', jsonPath };
    if (mdRead.status !== 'MISSING') return { status: 'UNSAFE', jsonPath };
  }
  return { status: 'MISSING', jsonPath };
}

/**
 * Lê a única fonte do contrato: JSON. Um alvo `.md` resolve para o
 * `contract.json` irmão (o render); `.md` sem JSON irmão é rejeitado
 * (`MD_ONLY`), nunca parseado como autoria em prosa.
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number }} [options]
 * @returns {{ status: string, jsonPath: string | null, data?: any, markdown?: string, diagnostics?: any[] }}
 */
export function readContractJsonSource(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const jsonPath = resolveContractJsonPath(contractPath);
  if (!jsonPath) return { status: 'UNSUPPORTED', jsonPath: null };
  const readRes = readSafeUtf8Text(jsonPath, { repositoryRoot, maxBytes });
  if (readRes.status === 'MISSING') {
    return missingContractJsonSource(contractPath, jsonPath, { repositoryRoot, maxBytes });
  }
  if (readRes.status !== 'OK' || readRes.text === null) return { status: 'UNSAFE', jsonPath };
  const parsed = parseContractJson(readRes.text);
  if (!parsed.ok) return { status: 'INVALID', jsonPath, diagnostics: parsed.diagnostics, data: parsed.partialData ?? null };
  return { status: 'OK', jsonPath, data: parsed.data, markdown: renderContractMarkdown(parsed.data) };
}

/**
 * Projeta os dados internos na forma de autoria (defaults omitidos) — a
 * mesma forma gravada em contract.json e aceita em decision.json.
 * `parseContractJson(JSON.stringify(toDecisionAuthoring(data)))` expande
 * para os mesmos dados/digest quando os IDs seguem AC-1..N em ordem.
 * @param {any} data
 */
export function toDecisionAuthoring(data) {
  const authoring = {
    authorizedFiles: data.authorizedFiles.map((file) => (file.isNew ? `${file.path}:novo` : file.path)),
    scope: [...data.scope],
  };
  if (data.outOfScope?.length) authoring.outOfScope = [...data.outOfScope];
  if (data.decisions?.length) authoring.decisions = [...data.decisions];
  authoring.scenarios = data.scenarios.map((scenario) => [
    scenario.kind, scenario.title, scenario.given, scenario.when, scenario.then,
  ]);
  if (data.risk === 'high') authoring.risk = 'high';
  if (data.tier === 'S') authoring.tier = 'S';
  return authoring;
}
