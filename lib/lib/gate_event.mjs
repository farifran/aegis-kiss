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
 * Re-reads an emitted gate event line. Returns the event object, or null when
 * the line is not a valid gate event (wrong prefix, malformed JSON, unknown
 * schema, or invalid shape).
 * @param {string} line
 * @returns {ReturnType<typeof buildGateFailureEvent> | null}
 */
export function parseGateEvent(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith(GATE_EVENT_PREFIX)) return null;
  let event;
  try {
    event = JSON.parse(trimmed.slice(GATE_EVENT_PREFIX.length));
  } catch {
    return null;
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null;
  if (event.schema !== GATE_EVENT_SCHEMA) return null;
  if (typeof event.command !== 'string' || event.command.length === 0) return null;
  if (typeof event.gate !== 'string' || event.gate.length === 0) return null;
  if (event.ok !== false) return null;
  if (typeof event.code !== 'string' || event.code.length === 0) return null;
  if (event.fixHint !== null && typeof event.fixHint !== 'string') return null;
  if (event.codes !== undefined) {
    if (!Array.isArray(event.codes)) return null;
    if (event.codes.some((value) => typeof value !== 'string' || value.length === 0)) return null;
  }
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
