import { isPlainObject } from './canonical_json.mjs';

export const GATE_EVENT_SCHEMA = 'aegis.gate_event.v1';
export const GATE_EVENT_PREFIX = '[AEGIS][EVENT] ';

function normalizeFixHint(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * @param {{
 *   command: string,
 *   gate: string,
 *   code?: string | null,
 *   fixHint?: string | null,
 *   codes?: string[] | null,
 * }} input
 */
export function buildGateFailureEvent({ command, gate, code = null, fixHint = null, codes = null }) {
  const event = {
    schema: GATE_EVENT_SCHEMA,
    command: typeof command === 'string' && command.length > 0 ? command : 'cli',
    gate: typeof gate === 'string' && gate.length > 0 ? gate : 'cli',
    ok: false,
    code: typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN',
    fixHint: normalizeFixHint(fixHint),
  };
  if (Array.isArray(codes)) {
    const normalizedCodes = codes.filter((value) => typeof value === 'string' && value.length > 0);
    if (normalizedCodes.length > 0) event.codes = normalizedCodes;
  }
  return event;
}

/** @param {ReturnType<typeof buildGateFailureEvent>} event */
export function formatGateEvent(event) {
  return `${GATE_EVENT_PREFIX}${JSON.stringify(event)}\n`;
}

/**
 * @param {((chunk: string) => void) | null | undefined} write
 * @param {Parameters<typeof buildGateFailureEvent>[0]} input
 */
export function emitGateFailure(write, input) {
  if (typeof write !== 'function') return;
  write(formatGateEvent(buildGateFailureEvent(input)));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isValidGateEventHeader(parsed) {
  return parsed['schema'] === GATE_EVENT_SCHEMA
    && parsed['ok'] === false
    && isNonEmptyString(parsed['command'])
    && isNonEmptyString(parsed['gate'])
    && isNonEmptyString(parsed['code']);
}

function normalizeCodesField(rawCodes) {
  if (rawCodes === undefined) return { ok: true, codes: null };
  if (!Array.isArray(rawCodes) || rawCodes.some((value) => !isNonEmptyString(value))) return { ok: false, codes: null };
  return { ok: true, codes: rawCodes.length > 0 ? [...rawCodes] : null };
}

/**
 * @param {unknown} parsed
 * @returns {{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] } | null}
 */
function normalizeParsedGateEvent(parsed) {
  if (!isPlainObject(parsed) || !isValidGateEventHeader(parsed)) return null;
  const fixHint = parsed['fixHint'];
  if (fixHint !== null && typeof fixHint !== 'string') return null;
  const normalizedCodes = normalizeCodesField(parsed['codes']);
  if (!normalizedCodes.ok) return null;
  const event = {
    schema: GATE_EVENT_SCHEMA,
    command: /** @type {string} */ (parsed['command']),
    gate: /** @type {string} */ (parsed['gate']),
    ok: /** @type {false} */ (false),
    code: /** @type {string} */ (parsed['code']),
    fixHint,
  };
  if (normalizedCodes.codes) event.codes = normalizedCodes.codes;
  return event;
}

/**
 * @param {string} line
 * @returns {{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] } | null}
 */
function parseGateEventLine(line) {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(GATE_EVENT_PREFIX)) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed.slice(GATE_EVENT_PREFIX.length).trim());
  } catch {
    return null;
  }
  return normalizeParsedGateEvent(parsed);
}

/**
 * Extrai somente linhas `[AEGIS][EVENT]` com JSON válido no schema versionado.
 * Linhas malformadas ou com campos inválidos são ignoradas (parser estrito).
 * @param {unknown} text
 * @returns {Array<{ schema: string, command: string, gate: string, ok: false, code: string, fixHint: string | null, codes?: string[] }>}
 */
export function parseGateEvents(text) {
  if (typeof text !== 'string' || !text.includes(GATE_EVENT_PREFIX)) return [];
  const events = [];
  for (const line of text.split(/\r?\n/gu)) {
    const event = parseGateEventLine(line);
    if (event) events.push(event);
  }
  return events;
}
