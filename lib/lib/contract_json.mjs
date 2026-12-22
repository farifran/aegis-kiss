import { compareCodeUnits, isPlainObject } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { CONTRACT_SEMANTICS_SCHEMA, buildContractDiagnostic } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';

export const CONTRACT_JSON_FILE_NAME = 'contract.json';

/**
 * Template canônico de autoria compacta (decision.json), fonte única para brief e next.
 * Semântico (250 B, uma vez por sessão; delta MCP omite repetições): ensina forma e
 * significado — decisions/risk existem e o 2º cenário é falha/fronteira — como o
 * esqueleto legado fazia, sem prosa de regras.
 */
export function buildCompactDecisionTemplate() {
  return {
    scope: ['<mudança objetiva>'],
    authorizedFiles: ['src/<arquivo>'],
    decisions: ['<decisão>'],
    risk: 'normal',
    scenarios: [
      ['fluxo principal', '<dado>', '<quando>', '<então>'],
      ['falha ou fronteira', '<dado inválido>', '<quando>', '<erro controlado>'],
    ],
  };
}

const requiredRootKeys = ['scope', 'authorizedFiles', 'scenarios'];
const allowedRootKeys = new Set(['schema', 'scope', 'authorizedFiles', 'outOfScope', 'decisions', 'risk', 'scenarios']);
const allowedFileKeys = new Set(['path', 'isNew']);
const requiredScenarioKeys = ['id', 'title', 'given', 'when', 'then'];
const allowedScenarioKeys = new Set(requiredScenarioKeys);
const scenarioIdPattern = /^AC-\d+(?:-\d+)?$/iu;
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

function parseCompactAuthorizedFile(item, index, diagnostics) {
  const pointer = pointerFor(['authorizedFiles', index]);
  const compact = item.trim();
  const isNew = /:(?:novo|new)$/iu.test(compact);
  const rawPath = isNew ? compact.replace(/:(?:novo|new)$/iu, '') : compact;
  return { path: readTrimmedSingleLineString(rawPath, pointer, diagnostics, 'authorizedFiles'), isNew, pointer };
}

function parseCompactScenario(item, index, diagnostics, seenIds) {
  const pointer = pointerFor(['scenarios', index]);
  const keys = ['title', 'given', 'when', 'then'];
  if (item.length !== keys.length) {
    pushInvalid(diagnostics, pointer, 'Cenário compacto deve ser [title, given, when, then].');
    return null;
  }
  const fields = { id: `AC-${index + 1}` };
  let valid = true;
  keys.forEach((key, keyIndex) => {
    const value = readTrimmedSingleLineString(item[keyIndex], pointerFor(['scenarios', index, keyIndex]), diagnostics, `scenarios[${index}][${keyIndex}]`);
    if (value === null) valid = false;
    else fields[key] = value;
  });
  if (seenIds.has(fields.id)) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_MISSING_SCENARIO_IDS', pointer, `ID de cenário duplicado em scenarios[${index}]: "${fields.id}".`));
    return null;
  }
  seenIds.set(fields.id, index);
  return valid ? fields : null;
}

function validateAuthorizedFiles(raw, diagnostics) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/authorizedFiles', 'authorizedFiles deve ser uma lista de strings compactas ou objetos { path, isNew }.');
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
    if (typeof item === 'string') {
      const parsed = parseCompactAuthorizedFile(item, index, diagnostics);
      pushAuthorizedFile({ seen, out, ...parsed, index, diagnostics });
      return;
    }
    if (!isPlainObject(item)) {
      pushInvalid(diagnostics, basePointer, 'Cada item de authorizedFiles deve ser string compacta ou objeto { path, isNew }.');
      return;
    }
    for (const key of Object.keys(item).sort(compareCodeUnits)) {
      if (!allowedFileKeys.has(key)) pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, key]), `Campo desconhecido em authorizedFiles: ${key}.`);
    }
    const itemPath = item['path'];
    const itemIsNew = item['isNew'];
    const pointer = pointerFor(['authorizedFiles', index, 'path']);
    const path = readTrimmedSingleLineString(itemPath, pointer, diagnostics, 'authorizedFiles.path');
    if (itemIsNew !== undefined && typeof itemIsNew !== 'boolean') {
      pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, 'isNew']), 'authorizedFiles.isNew deve ser booleano.');
    }
    pushAuthorizedFile({ seen, out, path, isNew: itemIsNew === true, index, pointer, diagnostics });
  });
  return out;
}


function readObjectScenarioFields(item, index, diagnostics) {
  const fields = {};
  let valid = true;
  for (const key of requiredScenarioKeys) {
    if (!(key in item)) {
      if (key === 'id') fields.id = `AC-${index + 1}`;
      else {
        pushInvalid(diagnostics, pointerFor(['scenarios', index, key]), `Campo obrigatório ausente em scenarios: ${key}.`);
        valid = false;
      }
      continue;
    }
    const value = readTrimmedSingleLineString(item[key], pointerFor(['scenarios', index, key]), diagnostics, `scenarios[${index}].${key}`);
    if (value === null) valid = false;
    else fields[key] = value;
  }
  return { fields, valid };
}

function validateScenarios(raw, diagnostics) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/scenarios', 'scenarios deve ser uma lista de arrays compactos ou objetos { id, title, given, when, then }.');
    return [];
  }
  if (raw.length < 2) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INSUFFICIENT_SCENARIOS', '/scenarios', 'scenarios deve conter ao menos 2 cenários completos.'));
  }
  const out = [];
  const seenIds = new Map();
  raw.forEach((item, index) => {
    const basePointer = pointerFor(['scenarios', index]);
    if (Array.isArray(item)) {
      const fields = parseCompactScenario(item, index, diagnostics, seenIds);
      if (fields) out.push(fields);
      return;
    }
    if (!isPlainObject(item)) {
      pushInvalid(diagnostics, basePointer, 'Cada item de scenarios deve ser array compacto ou objeto { id, title, given, when, then }.');
      return;
    }
    for (const key of Object.keys(item).sort(compareCodeUnits)) {
      if (!allowedScenarioKeys.has(key)) pushInvalid(diagnostics, pointerFor(['scenarios', index, key]), `Campo desconhecido em scenarios: ${key}.`);
    }
    const { fields, valid: fieldsValid } = readObjectScenarioFields(item, index, diagnostics);
    let valid = fieldsValid;
    if (typeof fields.id === 'string') {
      const normalizedId = fields.id.toUpperCase();
      if (!scenarioIdPattern.test(normalizedId)) {
        diagnostics.push(makeJsonDiagnostic(
          'CONTRACT_MISSING_SCENARIO_IDS',
          pointerFor(['scenarios', index, 'id']),
          `ID de cenário inválido em scenarios[${index}].id: "${fields.id}" (use AC-N).`,
        ));
        valid = false;
      } else if (seenIds.has(normalizedId)) {
        diagnostics.push(makeJsonDiagnostic(
          'CONTRACT_MISSING_SCENARIO_IDS',
          pointerFor(['scenarios', index, 'id']),
          `ID de cenário duplicado em scenarios[${index}].id: "${normalizedId}".`,
        ));
        valid = false;
      } else {
        seenIds.set(normalizedId, index);
        fields.id = normalizedId;
      }
    }
    if (valid) out.push(fields);
  });
  return out;
}

function validateRootObject(parsed, diagnostics) {
  for (const key of Object.keys(parsed).sort(compareCodeUnits)) {
    if (!allowedRootKeys.has(key)) pushInvalid(diagnostics, pointerFor([key]), `Campo desconhecido em contract.json: ${key}.`);
  }
  for (const key of requiredRootKeys) {
    if (!(key in parsed)) pushInvalid(diagnostics, pointerFor([key]), `Campo obrigatório ausente em contract.json: ${key}.`);
  }
  if (parsed['schema'] !== undefined && parsed['schema'] !== CONTRACT_SEMANTICS_SCHEMA) {
    pushInvalid(diagnostics, '/schema', `schema deve ser "${CONTRACT_SEMANTICS_SCHEMA}".`);
  }
}

function validateRiskField(parsed, diagnostics) {
  const rawRisk = parsed['risk'];
  if (rawRisk === undefined) return 'normal';
  if (rawRisk === 'normal' || rawRisk === 'high') return rawRisk;
  diagnostics.push(makeJsonDiagnostic('CONTRACT_INVALID_RISK', '/risk', 'Risco inválido em /risk: use "normal" ou "high".'));
  return 'normal';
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
 * Valida estritamente o payload de `.harness/runtime/contract.json` contra o schema
 * derivado de `aegis.contract_semantics.v1`. Nunca lança exceção.
 * @param {unknown} rawText
 * @returns {{ ok: true, data: any, diagnostics: [] } | { ok: false, data: null, diagnostics: any[] }}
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
  const scenarios = validateScenarios(parsed['scenarios'], diagnostics);
  if (diagnostics.length > 0) return { ok: false, data: null, diagnostics };
  return {
    ok: true,
    data: { schema: CONTRACT_SEMANTICS_SCHEMA, scope, authorizedFiles, outOfScope, decisions, risk, scenarios },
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

/**
 * Renderiza o contrato canônico em Markdown determinístico (somente leitura) e devolve
 * o mapa de linha (1-based) para JSON pointer para diagnósticos de campo.
 * @param {any} data
 * @returns {{ markdown: string, linePointers: Array<string | null> }}
 */
export function renderContractMarkdown(data) {
  const lines = [];
  const linePointers = [];
  /**
   * @param {string} line
   * @param {string | null} [pointer]
   */
  const add = (line, pointer = null) => {
    lines.push(line);
    linePointers.push(pointer);
  };
  add(`<!-- Gerado a partir de ${CONTRACT_JSON_FILE_NAME} — somente leitura; não edite como fonte. -->`);
  add('');
  add('# Contrato');
  add('');
  add('## Escopo');
  data.scope.forEach((item, index) => add(`- ${item}`, pointerFor(['scope', index])));
  add('');
  add('## Arquivos');
  data.authorizedFiles
    .map((file, index) => ({ file, index }))
    .sort((left, right) => compareCodeUnits(left.file.path, right.file.path))
    .forEach(({ file, index }) => {
      add(`- \`${file.path}\`${file.isNew ? ' [novo]' : ''}`, pointerFor(['authorizedFiles', index, 'path']));
    });
  add('');
  if (data.outOfScope.length > 0) {
    add('## Fora do escopo');
    data.outOfScope
      .map((item, index) => ({ item, index }))
      .sort((left, right) => compareCodeUnits(left.item, right.item))
      .forEach(({ item, index }) => add(`- ${item}`, pointerFor(['outOfScope', index])));
    add('');
  }
  add('## Decisões');
  add(`- Risco: ${data.risk === 'high' ? 'alto' : 'normal'}`, '/risk');
  data.decisions.forEach((item, index) => add(`- ${item}`, pointerFor(['decisions', index])));
  add('');
  add('## Casos de prova');
  data.scenarios
    .map((scenario, index) => ({ scenario, index }))
    .sort(compareScenarios)
    .forEach(({ scenario, index }, sortedIndex) => {
      if (sortedIndex > 0) add('');
      add(`### ${scenario.id}: ${scenario.title}`, pointerFor(['scenarios', index, 'title']));
      add(`- Dado: ${scenario.given}`, pointerFor(['scenarios', index, 'given']));
      add(`- Quando: ${scenario.when}`, pointerFor(['scenarios', index, 'when']));
      add(`- Então: ${scenario.then}`, pointerFor(['scenarios', index, 'then']));
    });
  return { markdown: `${lines.join('\n')}\n`, linePointers };
}

/**
 * @param {string} contractPath
 * @returns {string | null}
 */
export function resolveContractJsonPath(contractPath) {
  if (typeof contractPath !== 'string' || contractPath.length === 0) return null;
  if (contractPath.endsWith('.json')) return contractPath;
  if (contractPath.endsWith('.md')) return contractPath.replace(/\.md$/u, '.json');
  return null;
}

/**
 * Lê a fonte canônica do contrato quando `contract.json` existe (ou quando o alvo é JSON).
 * Se o alvo é Markdown e não há JSON irmão, retorna `mode: 'markdown'` para o adaptador legado.
 * @param {string} contractPath
 * @param {{ repositoryRoot?: string | null | undefined, maxBytes?: number }} [options]
 */
export function readContractJsonSource(contractPath, { repositoryRoot = undefined, maxBytes = defaultMaxSafeReadBytes } = {}) {
  const targetIsJson = typeof contractPath === 'string' && contractPath.endsWith('.json');
  const jsonPath = resolveContractJsonPath(contractPath);
  if (!jsonPath) return { mode: 'markdown' };
  const readRes = readSafeUtf8Text(jsonPath, { repositoryRoot, maxBytes });
  if (readRes.status === 'MISSING') {
    return targetIsJson ? { mode: 'json', status: 'MISSING', jsonPath } : { mode: 'markdown' };
  }
  if (readRes.status !== 'OK' || readRes.text === null) {
    return { mode: 'json', status: 'UNSAFE', jsonPath };
  }
  const parsed = parseContractJson(readRes.text);
  if (!parsed.ok) {
    return { mode: 'json', status: 'INVALID', jsonPath, diagnostics: parsed.diagnostics };
  }
  const rendered = renderContractMarkdown(parsed.data);
  return {
    mode: 'json',
    status: 'OK',
    jsonPath,
    data: parsed.data,
    markdown: rendered.markdown,
    linePointers: rendered.linePointers,
  };
}

function findAuthorizedFilePointer(data, token) {
  if (!data || typeof token !== 'string') return null;
  const files = Array.isArray(data.authorizedFiles) ? data.authorizedFiles : [];
  const normalized = token.replace(/^\.\//u, '').replaceAll('\\', '/');
  const index = files.findIndex((file) => file?.path === token || file?.path === normalized);
  return index >= 0 ? pointerFor(['authorizedFiles', index, 'path']) : null;
}

function findScenarioPointer(data, token) {
  if (!data || typeof token !== 'string') return null;
  const scenarios = Array.isArray(data.scenarios) ? data.scenarios : [];
  const index = scenarios.findIndex((scenario) => scenario?.id?.toLowerCase() === token.toLowerCase());
  return index >= 0 ? pointerFor(['scenarios', index, 'id']) : null;
}

function resolveDiagnosticLine(diagnostic) {
  if (Number.isInteger(diagnostic?.evidence?.line)) return diagnostic.evidence.line;
  if (typeof diagnostic?.message !== 'string') return null;
  const match = diagnostic.message.match(/contract\.md:L(\d+)/u);
  return match ? Number.parseInt(match[1], 10) : null;
}

function pointerFromDiagnosticLine(diagnostic, linePointers) {
  const line = resolveDiagnosticLine(diagnostic);
  if (!Number.isInteger(line) || line < 1 || line > linePointers.length) return null;
  return linePointers[line - 1] ?? null;
}

function pointerFromDiagnosticEvidence(diagnostic, data) {
  return findAuthorizedFilePointer(data, diagnostic?.evidence?.file)
    ?? findAuthorizedFilePointer(data, diagnostic?.evidence?.token)
    ?? findScenarioPointer(data, diagnostic?.evidence?.token);
}

function resolveDiagnosticPointer(diagnostic, linePointers, data) {
  return pointerFromDiagnosticLine(diagnostic, linePointers) ?? pointerFromDiagnosticEvidence(diagnostic, data);
}

function annotateDiagnostic(diagnostic, linePointers, data) {
  if (diagnostic?.evidence?.field) return diagnostic;
  const pointer = resolveDiagnosticPointer(diagnostic, linePointers, data);
  if (!pointer) return diagnostic;
  const message = typeof diagnostic.message === 'string' && diagnostic.message.includes(pointer)
    ? diagnostic.message
    : `${diagnostic.message} (campo: ${pointer})`;
  return {
    ...diagnostic,
    message,
    evidence: { ...(diagnostic.evidence ?? {}), field: pointer, source: CONTRACT_JSON_FILE_NAME },
  };
}

/**
 * Associa diagnósticos do validador Markdown ao JSON pointer do campo de origem,
 * mantendo `code` e `action` (fixHint) do catálogo existente.
 * @param {any[]} diagnostics
 * @param {{ linePointers?: Array<string | null>, data?: any }} source
 * @returns {any[]}
 */
export function annotateDiagnosticsWithJsonPointers(diagnostics, source) {
  const linePointers = Array.isArray(source?.linePointers) ? source.linePointers : [];
  const data = source?.data ?? null;
  return diagnostics.map((diagnostic) => annotateDiagnostic(diagnostic, linePointers, data));
}


/**
 * Projeta o contrato canônico na forma compacta de autoria (defaults omitidos).
 * `parseContractJson(JSON.stringify(toCompactContractAuthoring(data)))` expande
 * para o mesmo canônico/digest quando os IDs seguem AC-1..N em ordem.
 * @param {any} data
 */
export function toCompactContractAuthoring(data) {
  const compact = {
    scope: [...data.scope],
    authorizedFiles: data.authorizedFiles.map((file) => (file.isNew ? `${file.path}:novo` : file.path)),
    scenarios: data.scenarios.map((scenario) => [scenario.title, scenario.given, scenario.when, scenario.then]),
  };
  if (data.outOfScope?.length) compact.outOfScope = [...data.outOfScope];
  if (data.decisions?.length) compact.decisions = [...data.decisions];
  if (data.risk === 'high') compact.risk = 'high';
  return compact;
}
