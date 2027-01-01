// Copied from cursor/ciclo-testes commit 639a07ad (visão mutável em teste).
// Do not rewrite: this lane reuses the kept pass, it does not own it.
// Test files keep `as any` mainly to write readonly fixture state. A mutable
// view (`as unknown as { -readonly [K in keyof T]: T[K] }`) restores the real
// type of T and still allows the assignment the test needs.

const TYPE_PRINT_LIMIT = 180;

const BUILTIN_TYPE_NAMES = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'unknown', 'never',
  'void', 'undefined', 'null', 'Record', 'Partial', 'Readonly', 'Required', 'Pick',
  'Omit', 'Exclude', 'Extract', 'NonNullable', 'Parameters', 'ReturnType', 'Array',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error',
  'HTMLElement', 'HTMLInputElement', 'HTMLScriptElement', 'HTMLTemplateElement',
  'Window', 'Document', 'DocumentFragment', 'Event', 'Node', 'Element', 'CSS',
  'ServiceWorkerRegistration', 'ServiceWorker', 'Worker', 'IDBDatabase',
  'IDBRequest', 'Response', 'Request', 'Headers', 'URL', 'Blob', 'File',
  'FormData', 'AbortController', 'AbortSignal', 'KeyboardEvent', 'MouseEvent',
  'PointerEvent', 'TouchEvent', 'CustomEvent', 'MessageEvent', 'Storage',
]);

function isDiscardedTypeText(text) {
  if (typeof text !== 'string') return true;
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || t.length > TYPE_PRINT_LIMIT) return true;
  if (/^(any|unknown|never|object|undefined|null|void|\{\}|error|intrinsic)$/i.test(t)) return true;
  if (/\bany\b/.test(t) || /\berror\b/.test(t)) return true;
  if (t.includes('...') || t.includes('import(')) return true;
  return false;
}

function printType(ts, checker, type, node) {
  if (!type) return null;
  try {
    return checker.typeToString(
      type, node,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    );
  } catch {
    return null;
  }
}

function isUnusableType(ts, type, text) {
  if (!type) return true;
  const flags = type.flags || 0;
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Undefined
    | ts.TypeFlags.Null | ts.TypeFlags.Void)) return true;
  if (type.intrinsicName === 'error') return true;
  return isDiscardedTypeText(text);
}

function typeNamesVisible(typeText, fileText) {
  const ids = String(typeText).match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) || [];
  for (const id of ids) {
    if (BUILTIN_TYPE_NAMES.has(id)) continue;
    if (id === 'keyof' || id === 'in' || id === 'readonly' || id === 'typeof' || id === 'infer') continue;
    if (!new RegExp(`\\b${id}\\b`).test(fileText)) return false;
  }
  return true;
}

export function isTestLintFile(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  const n = rel.replace(/\\/g, '/');
  return /\.test\.tsx?$/.test(n)
    || /(^|\/)tests\//.test(n)
    || /(^|\/)vitest\.setup\.tsx?$/.test(n)
    || /(^|\/)test-utils\.tsx?$/.test(n)
    || /(^|\/)__mocks__\//.test(n)
    || /(^|\/)__fakes__\//.test(n);
}

function asAnyCastNode(ts, occ) {
  if (!ts || !occ) return null;
  const p = occ?.node?.parent;
  if (!p) return null;
  if ((ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)) && p.type === occ.node) return p;
  return null;
}

function unwrapParens(ts, node) {
  let cur = node;
  while (cur && cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
  return cur;
}

export function isMutableViewSite(ts, occ) {
  if (!ts || !occ) return false;
  const cast = asAnyCastNode(ts, occ);
  if (!cast) return false;
  const cur = unwrapParens(ts, cast);
  const p = cur.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === cur) return true;
  if (ts.isElementAccessExpression(p) && p.expression === cur) return true;
  return false;
}

function mutableViewTypeText(typeText) {
  if (typeof typeText !== 'string') return null;
  const t = typeText.replace(/\s+/g, ' ').trim();
  if (!t || t.length > 80) return null;
  if (/^(any|unknown|never|object|undefined|null|void|\{\}|error)$/i.test(t)) return null;
  if (/\bany\b/.test(t) || t.includes('import(') || t.includes('...')) return null;
  return `{ -readonly [K in keyof ${t}]: ${t}[K] }`;
}

export function mutableViewEditsFromSession(session, collectOccurrencesFromSession) {
  const edits = [];
  if (!session || typeof collectOccurrencesFromSession !== 'function') return edits;
  for (const occ of collectOccurrencesFromSession(session)) {
    if (!isTestLintFile(occ.file) || occ.kind !== 'cast') continue;
    if (!isMutableViewSite(session.ts, occ)) continue;
    const cast = asAnyCastNode(session.ts, occ);
    if (!cast || !cast.expression) continue;
    let type;
    try { type = occ.checker.getTypeAtLocation(cast.expression); } catch { continue; }
    const printed = printType(session.ts, occ.checker, type, cast.expression);
    if (isUnusableType(session.ts, type, printed)) continue;
    const view = mutableViewTypeText(printed);
    if (!view) continue;
    if (!typeNamesVisible(printed, occ.sourceFile.text) && !/^(Window|Document|Event|Node|Element)$/.test(printed)) continue;
    const candidate = { rung: 'mutable-view', typeText: view, source: 'mutable-view', asUnknownAs: true };
    edits.push({
      file: occ.file,
      start: cast.expression.getEnd(),
      end: occ.end,
      text: ` as unknown as ${view}`,
      occ,
      candidate,
    });
  }
  return edits;
}
