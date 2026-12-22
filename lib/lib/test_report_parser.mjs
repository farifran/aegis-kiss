import { readSafeUtf8Text } from './safe_fs.mjs';

const maxReportFileBytes = 16 * 1024 * 1024;
const jestStatusMap = {
  passed: 'passed',
  failed: 'failed',
  pending: 'skipped',
  skipped: 'skipped',
  disabled: 'skipped',
  todo: 'todo',
};
const xmlNamedEntities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

function isValidXmlCodePoint(cp) {
  return Number.isInteger(cp) && cp >= 1 && cp <= 0x10FFFF
    && !(cp >= 0xD800 && cp <= 0xDFFF) && cp !== 0xFFFE && cp !== 0xFFFF;
}

function decodeXmlEntityToken(token) {
  const named = xmlNamedEntities.get(token);
  if (named !== undefined) return named;
  let numeric = null;
  if (token.startsWith('#x') || token.startsWith('#X')) numeric = Number.parseInt(token.slice(2), 16);
  else if (token.startsWith('#')) numeric = Number.parseInt(token.slice(1), 10);
  return numeric !== null && isValidXmlCodePoint(numeric) ? String.fromCodePoint(numeric) : null;
}

/** @returns {string | null} null em entidade desconhecida/inválida ou '&' solto. */
function decodeXmlEntities(raw) {
  if (!raw.includes('&')) return raw;
  let invalid = false;
  const decoded = raw.replace(/&([A-Za-z]+|#\d+|#x[0-9A-Fa-f]+);/gu, (_m, token) => {
    const value = decodeXmlEntityToken(token);
    if (value === null) invalid = true;
    return value ?? '';
  });
  // '&' solto é o que sobra no texto cru fora de uma entidade válida;
  // o '&' decodificado de &amp;/&#38; é conteúdo legítimo, não erro.
  const strayAmpersand = raw.replace(/&(?:[A-Za-z]+|#\d+|#x[0-9A-Fa-f]+);/gu, '').includes('&');
  return invalid || strayAmpersand ? null : decoded;
}

const aegisStatuses = new Set(['passed', 'failed', 'skipped', 'todo']);

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseAegisJsonTests(tests, normalizePath) {
  const results = [];
  for (const entry of tests) {
    if (!isPlainRecord(entry) || !isNonEmptyString(entry.file)
      || !isNonEmptyString(entry.title) || !aegisStatuses.has(entry.status)) return null;
    results.push({ file: normalizePath(entry.file), title: entry.title, status: entry.status });
  }
  return results;
}

function parseJestJsonSuites(suites, normalizePath) {
  const results = [];
  for (const suite of suites) {
    if (!isPlainRecord(suite) || !isNonEmptyString(suite.name)
      || !Array.isArray(suite.assertionResults)) return null;
    const file = normalizePath(suite.name);
    for (const assertion of suite.assertionResults) {
      const status = isPlainRecord(assertion) && typeof assertion.status === 'string'
        ? jestStatusMap[assertion.status.toLowerCase()]
        : undefined;
      if (!isPlainRecord(assertion) || !isNonEmptyString(assertion.title) || !status) return null;
      results.push({ file, title: assertion.title, status });
    }
  }
  return results;
}

function parseAegisOrJestJson(parsed, normalizePath) {
  if (!isPlainRecord(parsed)) return null;
  if (parsed.schema === 'aegis.test_report.v1') {
    return Array.isArray(parsed.tests) ? parseAegisJsonTests(parsed.tests, normalizePath) : null;
  }
  if (Array.isArray(parsed.testResults)) return parseJestJsonSuites(parsed.testResults, normalizePath);
  return null;
}



function isXmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isXmlNameChar(ch) {
  return (ch >= 'a' && ch <= 'z')
    || (ch >= 'A' && ch <= 'Z')
    || (ch >= '0' && ch <= '9')
    || ch === '_' || ch === '-' || ch === ':' || ch === '.';
}

/** @type {[string, string][]} */
const xmlSpecialPairs = [
  ['<?', '?>'],
  ['<!--', '-->'],
  ['<![CDATA[', ']]>'],
];

/**
 * DOCTYPE simples (sem subconjunto interno) é XML válido e comum em
 * relatórios JUnit: pula até o '>' respeitando aspas. Subconjunto interno
 * ('[' fora de aspas, onde vivem ENTITY/XXE/billion laughs) é rejeitado.
 * @returns {number} posição após o '>', ou -1 se inválido/proibido.
 */
function findXmlDoctypeClose(xml, start) {
  let quote = '';
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    } else if (ch === '[' || ch === '<') {
      return -1;
    }
  }
  return -1;
}

function skipXmlDoctype(xml, pos) {
  let i = skipXmlWhitespace(xml, pos + '<!DOCTYPE'.length);
  if (i === pos + '<!DOCTYPE'.length) return -1;
  const nameStart = i;
  while (i < xml.length && isXmlNameChar(xml[i])) i += 1;
  return i === nameStart ? -1 : findXmlDoctypeClose(xml, i);
}

function skipXmlSpecial(xml, pos, allowDoctype = false) {
  if (xml.startsWith('<!DOCTYPE', pos)) return allowDoctype ? skipXmlDoctype(xml, pos) : -1;
  // Outras declarações <!...> são rejeitadas, nunca puladas (XXE/billion laughs).
  if (xml.startsWith('<!', pos) && !xml.startsWith('<!--', pos) && !xml.startsWith('<![CDATA[', pos)) return -1;
  for (const [open, close] of xmlSpecialPairs) {
    if (xml.startsWith(open, pos)) {
      const end = xml.indexOf(close, pos + open.length);
      return end >= 0 ? end + close.length : -1;
    }
  }
  return -2;
}

function findXmlTagClose(xml, start) {
  let quote = '';
  for (let i = start; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '<') {
      return -1;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function skipXmlWhitespace(text, start) {
  let i = start;
  while (i < text.length && isXmlSpace(text[i])) i += 1;
  return i;
}

function parseSingleXmlAttribute(attrText, start) {
  let i = start;
  while (i < attrText.length && isXmlNameChar(attrText[i])) i += 1;
  const name = attrText.slice(start, i);
  if (!name) return null;
  i = skipXmlWhitespace(attrText, i);
  if (attrText[i] !== '=') return null;
  i = skipXmlWhitespace(attrText, i + 1);
  const quote = attrText[i];
  if (quote !== '"' && quote !== "'") return null;
  const valEnd = attrText.indexOf(quote, i + 1);
  if (valEnd < 0) return null;
  const value = decodeXmlEntities(attrText.slice(i + 1, valEnd));
  return value === null ? null : { name, value, next: valEnd + 1 };
}

function parseXmlAttributes(attrText) {
  const attrs = new Map();
  let i = skipXmlWhitespace(attrText, 0);
  while (i < attrText.length) {
    const parsed = parseSingleXmlAttribute(attrText, i);
    if (!parsed || attrs.has(parsed.name)) return null;
    attrs.set(parsed.name, parsed.value);
    i = skipXmlWhitespace(attrText, parsed.next);
  }
  return attrs;
}

function resolveTestcaseFile(attrs, normalizePath, resolveClassnameFile) {
  const fileAttr = attrs.get('file') ?? '';
  if (fileAttr.trim()) return normalizePath(fileAttr.trim());
  const classname = (attrs.get('classname') ?? '').trim();
  if (!classname) return '';
  if (resolveClassnameFile) {
    const resolved = resolveClassnameFile(classname);
    if (resolved) return resolved;
  }
  return normalizePath(classname.replaceAll('.', '/'));
}

function finalizeTestcase(tc) {
  let status = 'passed';
  if (tc.hasFailure) status = 'failed';
  else if (tc.hasSkipped) status = 'skipped';
  return { file: tc.file, title: tc.title, status };
}

function parseOpenTagHeader(rawInner) {
  const selfClosing = rawInner.endsWith('/');
  const body = (selfClosing ? rawInner.slice(0, -1) : rawInner).trimEnd();
  let nameEnd = 0;
  while (nameEnd < body.length && isXmlNameChar(body[nameEnd])) nameEnd += 1;
  const tagName = body.slice(0, nameEnd);
  if (!tagName) return null;
  const rest = body.slice(nameEnd);
  if (rest.length > 0 && !isXmlSpace(rest[0])) return null;
  const attrs = parseXmlAttributes(rest);
  if (!attrs) return null;
  return { tagName, selfClosing, attrs };
}

function openTestcase(state, tagInfo, normalizePath, resolveClassnameFile) {
  if (state.currentTestcase || !state.stack.includes('testsuite')) return false;
  const title = tagInfo.attrs.get('name') ?? '';
  if (!title.trim()) return false;
  const tc = {
    file: resolveTestcaseFile(tagInfo.attrs, normalizePath, resolveClassnameFile),
    title,
    hasFailure: false,
    hasSkipped: false,
  };
  if (tagInfo.selfClosing) state.results.push(finalizeTestcase(tc));
  else state.currentTestcase = tc;
  return true;
}

function enterXmlRoot(state) {
  if (state.stack.length > 0) return true;
  if (state.sawRoot) return false;
  state.sawRoot = true;
  return true;
}

function handleXmlOpenTag(state, tagInfo, normalizePath, resolveClassnameFile) {
  const { tagName, selfClosing } = tagInfo;
  if (!enterXmlRoot(state)) return false;
  if (tagName === 'testsuite' || tagName === 'testsuites') state.sawSuite = true;
  if (tagName === 'testcase') {
    if (!openTestcase(state, tagInfo, normalizePath, resolveClassnameFile)) return false;
  } else if (tagName === 'failure' || tagName === 'error' || tagName === 'skipped') {
    if (!state.currentTestcase) return false;
    if (tagName === 'skipped') state.currentTestcase.hasSkipped = true;
    else state.currentTestcase.hasFailure = true;
  }
  if (!selfClosing) state.stack.push(tagName);
  return true;
}

function handleXmlCloseTag(state, rawInner) {
  const closeName = rawInner.slice(1).trim();
  if (!closeName || state.stack.length === 0 || state.stack[state.stack.length - 1] !== closeName) {
    return false;
  }
  state.stack.pop();
  if (closeName === 'testcase' && state.currentTestcase) {
    state.results.push(finalizeTestcase(state.currentTestcase));
    state.currentTestcase = null;
  }
  return true;
}

function processXmlTag(state, rawInner, normalizePath, resolveClassnameFile) {
  if (rawInner.startsWith('/')) {
    return handleXmlCloseTag(state, rawInner);
  }
  const tagInfo = parseOpenTagHeader(rawInner);
  if (!tagInfo) return false;
  return handleXmlOpenTag(state, tagInfo, normalizePath, resolveClassnameFile);
}

function hasUnexpectedTopLevelText(state, text) {
  return state.stack.length === 0 && text.trim().length > 0;
}

/** @returns {number} próxima posição, -1 inválido, -2 não é especial. */
function consumeXmlSpecial(state, xml, lt) {
  const allowDoctype = !state.sawRoot && !state.sawDoctype && state.stack.length === 0;
  const specialNext = skipXmlSpecial(xml, lt, allowDoctype);
  if (specialNext >= 0 && xml.startsWith('<!DOCTYPE', lt)) state.sawDoctype = true;
  return specialNext;
}

function parseJunitXmlReport(xml, normalizePath, resolveClassnameFile) {
  const state = { stack: /** @type {string[]} */ ([]), sawSuite: false, sawRoot: false, sawDoctype: false, currentTestcase: null, results: [] };
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      if (hasUnexpectedTopLevelText(state, xml.slice(pos))) return null;
      break;
    }
    if (hasUnexpectedTopLevelText(state, xml.slice(pos, lt))) return null;
    const specialNext = consumeXmlSpecial(state, xml, lt);
    if (specialNext === -1) return null;
    if (specialNext >= 0) { pos = specialNext; continue; }

    const gt = findXmlTagClose(xml, lt + 1);
    if (gt < 0 || !processXmlTag(state, xml.slice(lt + 1, gt), normalizePath, resolveClassnameFile)) return null;
    pos = gt + 1;
  }
  return state.sawSuite && state.stack.length === 0 ? state.results : null;
}

function parseJsonTestReport(trimmed, normalizePath) {
  try {
    return parseAegisOrJestJson(JSON.parse(trimmed), normalizePath);
  } catch {
    return null;
  }
}

/**
 * Parser universal de relatórios de teste (zero deps, linear, fail-closed):
 * suporta `aegis.test_report.v1` JSON, Jest/Vitest JSON e JUnit XML (pytest).
 * @param {string} rawText
 * @param {{
 *   normalizePath?: (p: string) => string,
 *   resolveClassnameFile?: ((classname: string) => string | null) | null,
 * }} [options]
 */
export function parseStructuredTestReportContent(rawText, options = {}) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : (p) => String(p ?? '');
  const resolveClassnameFile = typeof options.resolveClassnameFile === 'function' ? options.resolveClassnameFile : null;

  if (trimmed.startsWith('<')) return parseJunitXmlReport(trimmed, normalizePath, resolveClassnameFile);
  if (!trimmed.startsWith('{')) return null;
  return parseJsonTestReport(trimmed, normalizePath);
}

/**
 * Lê arquivo regular (rejeitando symlink/ausente) e delega ao parser universal.
 * @param {string | null | undefined} reportPath
 * @param {{
 *   repositoryRoot?: string | null | undefined,
 *   normalizePath?: (p: string) => string,
 *   resolveClassnameFile?: ((classname: string) => string | null) | null,
 * }} [options]
 */
export function parseStructuredTestReportFile(reportPath, options = {}) {
  if (typeof reportPath !== 'string' || !reportPath.trim()) return null;
  const readRes = readSafeUtf8Text(reportPath, {
    repositoryRoot: options?.repositoryRoot,
    maxBytes: maxReportFileBytes,
  });
  if (readRes.status !== 'OK' || readRes.text === null) return null;
  try {
    return parseStructuredTestReportContent(readRes.text, options);
  } catch {
    return null;
  }
}
