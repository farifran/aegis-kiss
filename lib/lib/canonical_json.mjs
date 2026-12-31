import { createHash } from 'node:crypto';

export function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isStrictPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Canonical é para digest: valor que JSON coagiria/derrubaria em silêncio
// (NaN/Infinity viram null, bigint quebra, função/símbolo somem, Date/Map/
// classe viram {} ou string) tem de falhar alto, não gerar digest mentiroso.
// `undefined` é a exceção deliberada: mantém a semântica JSON (some em objeto,
// null em array) porque payloads atuais o usam como ausência opcional.
function assertCanonicalScalar(value) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError('canonical_json_unsupported:non_finite_number');
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new TypeError(`canonical_json_unsupported:${typeof value}`);
  }
}

function sortValue(value, seen = new Set()) {
  assertCanonicalScalar(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) throw new TypeError('canonical_json_unsupported:circular');
  if (!Array.isArray(value) && !isStrictPlainObject(value)) {
    throw new TypeError('canonical_json_unsupported:non_plain_object');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => sortValue(item, seen));
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareCodeUnits(left, right))
        .map(([key, item]) => [key, sortValue(item, seen)]),
    );
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value) {
  return JSON.stringify(sortValue(value));
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalDigest(value) {
  return sha256(canonicalJson(value));
}

/**
 * Digest curto para exibição em ledger: primeiros `length` caracteres hex do
 * canonicalDigest, sem prefixo. Padrão 12. Valor não-canônico propaga o
 * TypeError de canonicalDigest; length inválido lança RangeError.
 *
 * @param {unknown} value
 * @param {number} [length=12]
 * @returns {string}
 */
export function digestShort(value, length = 12) {
  if (!Number.isInteger(length) || length < 4 || length > 64) {
    throw new RangeError(`digestShort_length_invalid:${length}`);
  }
  return canonicalDigest(value).slice(0, length);
}

export function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
