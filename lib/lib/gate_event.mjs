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

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function validGateCodes(codes) {
  if (codes === undefined) return true;
  return Array.isArray(codes) && codes.every((value) => isNonEmptyString(value));
}

function parseGateEventJson(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith(GATE_EVENT_PREFIX)) return null;
  try {
    const event = JSON.parse(trimmed.slice(GATE_EVENT_PREFIX.length));
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return null;
    return event;
  } catch {
    return null;
  }
}

/**
 * Re-reads an emitted gate event line. Returns the event object, or null when
 * the line is not a valid gate event (wrong prefix, malformed JSON, unknown
 * schema, or invalid shape).
 * @param {string} line
 * @returns {ReturnType<typeof buildGateFailureEvent> | null}
 */
export function parseGateEvent(line) {
  const event = parseGateEventJson(line);
  if (!event) return null;
  if (event.schema !== GATE_EVENT_SCHEMA) return null;
  if (!isNonEmptyString(event.command) || !isNonEmptyString(event.gate) || event.ok !== false) return null;
  if (!isNonEmptyString(event.code)) return null;
  if (event.fixHint !== null && typeof event.fixHint !== 'string') return null;
  if (!validGateCodes(event.codes)) return null;
  return event;
}

/**
 * @param {((chunk: string) => void) | null | undefined} write
 * @param {Parameters<typeof buildGateFailureEvent>[0]} input
 */
export function emitGateFailure(write, input) {
  if (typeof write !== 'function') return;
  write(formatGateEvent(buildGateFailureEvent(input)));
}
