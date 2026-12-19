import { compareCodeUnits, isPlainObject } from './canonical_json.mjs';
import { aegisCommand } from './command_name.mjs';
import { CONTRACT_SEMANTICS_SCHEMA, buildContractDiagnostic } from './protocol_manifest.mjs';
import { defaultMaxSafeReadBytes, readSafeUtf8Text } from './safe_fs.mjs';

export const CONTRACT_JSON_FILE_NAME = 'contract.json';

const requiredRootKeys = ['schema', 'scope', 'authorizedFiles', 'scenarios'];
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
  return `Corrija o campo ${pointer} em .harness/runtime/${CONTRACT_JSON_FILE_NAME} e revalide com ${aegisCommand} verify-contract --dry-run.`;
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

function validateStringArray({ raw, pointerBase, diagnostics, label, required = false }) {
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
    if (value !== null) out.push(value);
  });
  return out;
}

function validateAuthorizedFiles(raw, diagnostics) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/authorizedFiles', 'authorizedFiles deve ser uma lista de objetos { path, isNew }.');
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
    if (!isPlainObject(item)) {
      pushInvalid(diagnostics, basePointer, 'Cada item de authorizedFiles deve ser um objeto.');
      return;
    }
    for (const key of Object.keys(item).sort(compareCodeUnits)) {
      if (!allowedFileKeys.has(key)) pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, key]), `Campo desconhecido em authorizedFiles: ${key}.`);
    }
    const itemPath = item['path'];
    const itemIsNew = item['isNew'];
    const path = readTrimmedSingleLineString(itemPath, pointerFor(['authorizedFiles', index, 'path']), diagnostics, 'authorizedFiles.path');
    if (path !== null && path.includes('`')) {
      pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, 'path']), 'authorizedFiles.path não pode conter crase.');
    }
    if (itemIsNew !== undefined && typeof itemIsNew !== 'boolean') {
      pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, 'isNew']), 'authorizedFiles.isNew deve ser booleano.');
    }
    if (path === null) return;
    const normalizedKey = path.replace(/^\.\//u, '').replaceAll('\\', '/');
    if (seen.has(normalizedKey)) {
      pushInvalid(diagnostics, pointerFor(['authorizedFiles', index, 'path']), `Caminho duplicado em authorizedFiles: ${path}.`);
      return;
    }
    seen.set(normalizedKey, index);
    out.push({ path, isNew: itemIsNew === true });
  });
  return out;
}

function validateScenarios(raw, diagnostics) {
  if (!Array.isArray(raw)) {
    pushInvalid(diagnostics, '/scenarios', 'scenarios deve ser uma lista de objetos { id, title, given, when, then }.');
    return [];
  }
  if (raw.length < 2) {
    diagnostics.push(makeJsonDiagnostic('CONTRACT_INSUFFICIENT_SCENARIOS', '/scenarios', 'scenarios deve conter ao menos 2 cenários completos.'));
  }
  const out = [];
  const seenIds = new Map();
  raw.forEach((item, index) => {
    const basePointer = pointerFor(['scenarios', index]);
    if (!isPlainObject(item)) {
      pushInvalid(diagnostics, basePointer, 'Cada item de scenarios deve ser um objeto.');
      return;
    }
    for (const key of Object.keys(item).sort(compareCodeUnits)) {
      if (!allowedScenarioKeys.has(key)) pushInvalid(diagnostics, pointerFor(['scenarios', index, key]), `Campo desconhecido em scenarios: ${key}.`);
    }
    const fields = {};
    let valid = true;
    for (const key of requiredScenarioKeys) {
      if (!(key in item)) {
        pushInvalid(diagnostics, pointerFor(['scenarios', index, key]), `Campo obrigatório ausente em scenarios: ${key}.`);
        valid = false;
        continue;
      }
      const value = readTrimmedSingleLineString(item[key], pointerFor(['scenarios', index, key]), diagnostics, `scenarios[${index}].${key}`);
      if (value === null) valid = false;
      else fields[key] = value;
    }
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
  const decisions = validateStringArray({ raw, pointerBase: ['decisions'], diagnostics, label: 'decisions' });
  decisions.forEach((decision, index) => {
    if (riskDeclarationLinePattern.test(decision)) {
      pushInvalid(diagnostics, pointerFor(['decisions', index]), 'decisions não pode conter linha de risco; use o campo risk.');
    }
  });
  return decisions;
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
