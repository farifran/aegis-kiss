import { readSafeUtf8Text } from './safe_fs.mjs';

const maxReportFileBytes = 16 * 1024 * 1024;
const jestStatusMap = {
  passed: 'passed',
  pending: 'skipped',
  skipped: 'skipped',
  disabled: 'skipped',
  todo: 'todo',
};
const goTestActions = new Set([
  'start', 'run', 'pause', 'cont', 'pass', 'bench', 'fail', 'output', 'skip', 'build-output', 'build-fail',
]);
const goTerminalStatusMap = {
  pass: 'passed',
  fail: 'failed',
  skip: 'skipped',
};
const xmlNamedEntities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

function decodeXmlEntityToken(token) {
  const named = xmlNamedEntities.get(token);
  if (named !== undefined) return named;
  if (token.startsWith('#x') || token.startsWith('#X')) {
    const cp = Number.parseInt(token.slice(2), 16);
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : `&${token};`;
  }
  if (token.startsWith('#')) {
    const cp = Number.parseInt(token.slice(1), 10);
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : `&${token};`;
  }
  return `&${token};`;
}

function decodeXmlEntities(raw) {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([A-Za-z]+|#\d+|#x[0-9A-Fa-f]+);/gu, (_m, token) => decodeXmlEntityToken(token));
}

function parseAegisOrJestJson(parsed, normalizePath) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.schema === 'aegis.test_report.v1' && Array.isArray(parsed.tests)) {
    return parsed.tests.map((t) => ({
      file: normalizePath(t?.file ?? ''),
      title: String(t?.title ?? ''),
      status: String(t?.status ?? 'failed'),
    }));
  }
  if (Array.isArray(parsed.testResults)) {
    return parsed.testResults.flatMap((suite) => {
      const file = normalizePath(suite?.name ?? '');
      const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : [];
      return assertions.map((a) => ({
        file,
        title: String(a?.title ?? ''),
        status: jestStatusMap[String(a?.status ?? 'failed').toLowerCase()] ?? 'failed',
      }));
    });
  }
  return null;
}

function resolveGoEventFile(parsed, normalizePath, resolvePackageFile) {
  const pkg = typeof parsed.Package === 'string' ? parsed.Package.trim() : '';
  const resolvedPkg = pkg && resolvePackageFile ? resolvePackageFile(pkg) : null;
  return resolvedPkg || (pkg ? normalizePath(pkg) : '') || pkg;
}

function parseGoTestEventLine(rawLine, normalizePath, resolvePackageFile) {
  let parsed;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return { valid: false, entry: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.Action !== 'string') {
    return { valid: false, entry: null };
  }
  if (!goTestActions.has(parsed.Action)) return { valid: false, entry: null };
  const status = goTerminalStatusMap[parsed.Action];
  const title = typeof parsed.Test === 'string' ? parsed.Test.trim() : '';
  if (!status || !title) return { valid: true, entry: null };
  return { valid: true, entry: { file: resolveGoEventFile(parsed, normalizePath, resolvePackageFile), title, status } };
}

function parseGoTestJsonLines(lines, normalizePath, resolvePackageFile) {
  const results = [];
  for (const rawLine of lines) {
    const item = parseGoTestEventLine(rawLine, normalizePath, resolvePackageFile);
    if (!item.valid) return null;
    if (item.entry) results.push(item.entry);
  }
  return lines.length > 0 ? results : null;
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

function skipXmlSpecial(xml, pos) {
  if (xml.startsWith('<?', pos)) {
    const end = xml.indexOf('?>', pos + 2);
    return end >= 0 ? end + 2 : -1;
  }
  if (xml.startsWith('<!--', pos)) {
    const end = xml.indexOf('-->', pos + 4);
    return end >= 0 ? end + 3 : -1;
  }
  if (xml.startsWith('<![CDATA[', pos)) {
    const end = xml.indexOf(']]>', pos + 9);
    return end >= 0 ? end + 3 : -1;
  }
  if (xml.startsWith('<!', pos)) {
    const end = xml.indexOf('>', pos + 2);
    return end >= 0 ? end + 1 : -1;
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
  return { name, value: decodeXmlEntities(attrText.slice(i + 1, valEnd)), next: valEnd + 1 };
}

function parseXmlAttributes(attrText) {
  const attrs = new Map();
  let i = skipXmlWhitespace(attrText, 0);
  while (i < attrText.length) {
    const parsed = parseSingleXmlAttribute(attrText, i);
    if (!parsed) return null;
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

function handleXmlOpenTag(state, tagInfo, normalizePath, resolveClassnameFile) {
  const { tagName, selfClosing, attrs } = tagInfo;
  if (tagName === 'testsuite' || tagName === 'testsuites') state.sawSuite = true;
  if (tagName === 'testcase') {
    const tc = {
      file: resolveTestcaseFile(attrs, normalizePath, resolveClassnameFile),
      title: attrs.get('name') ?? '',
      hasFailure: false,
      hasSkipped: false,
    };
    if (selfClosing) state.results.push(finalizeTestcase(tc));
    else state.currentTestcase = tc;
  } else if (state.currentTestcase) {
    if (tagName === 'failure' || tagName === 'error') state.currentTestcase.hasFailure = true;
    else if (tagName === 'skipped') state.currentTestcase.hasSkipped = true;
  }
  if (!selfClosing) state.stack.push(tagName);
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
  handleXmlOpenTag(state, tagInfo, normalizePath, resolveClassnameFile);
  return true;
}

function hasUnexpectedTopLevelText(state, text) {
  return state.stack.length === 0 && text.trim().length > 0;
}

function parseJunitXmlReport(xml, normalizePath, resolveClassnameFile) {
  const state = { stack: /** @type {string[]} */ ([]), sawSuite: false, currentTestcase: null, results: [] };
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      if (hasUnexpectedTopLevelText(state, xml.slice(pos))) return null;
      break;
    }
    if (hasUnexpectedTopLevelText(state, xml.slice(pos, lt))) return null;
    const specialNext = skipXmlSpecial(xml, lt);
    if (specialNext === -1) return null;
    if (specialNext >= 0) { pos = specialNext; continue; }

    const gt = findXmlTagClose(xml, lt + 1);
    if (gt < 0 || !processXmlTag(state, xml.slice(lt + 1, gt), normalizePath, resolveClassnameFile)) return null;
    pos = gt + 1;
  }
  return state.sawSuite && state.stack.length === 0 ? state.results : null;
}

function parseJsonOrGoTestReport(trimmed, normalizePath, resolvePackageFile) {
  try {
    const parsed = JSON.parse(trimmed);
    const jsonReport = parseAegisOrJestJson(parsed, normalizePath);
    if (jsonReport !== null) return jsonReport;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.Action === 'string') {
      return parseGoTestJsonLines([trimmed], normalizePath, resolvePackageFile);
    }
    return null;
  } catch {
    const lines = trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    return lines.length > 0 ? parseGoTestJsonLines(lines, normalizePath, resolvePackageFile) : null;
  }
}

/**
 * Parser universal de relatórios de teste (zero deps, linear, fail-closed):
 * suporta `aegis.test_report.v1` JSON, Jest/Vitest JSON, JUnit XML e `go test -json` NDJSON.
 * @param {string} rawText
 * @param {{
 *   normalizePath?: (p: string) => string,
 *   resolveClassnameFile?: ((classname: string) => string | null) | null,
 *   resolvePackageFile?: ((pkg: string) => string | null) | null,
 * }} [options]
 */
export function parseStructuredTestReportContent(rawText, options = {}) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const normalizePath = typeof options.normalizePath === 'function' ? options.normalizePath : (p) => String(p ?? '');
  const resolveClassnameFile = typeof options.resolveClassnameFile === 'function' ? options.resolveClassnameFile : null;
  const resolvePackageFile = typeof options.resolvePackageFile === 'function' ? options.resolvePackageFile : null;

  if (trimmed.startsWith('<')) return parseJunitXmlReport(trimmed, normalizePath, resolveClassnameFile);
  if (!trimmed.startsWith('{')) return null;
  return parseJsonOrGoTestReport(trimmed, normalizePath, resolvePackageFile);
}

/**
 * Lê arquivo regular (rejeitando symlink/ausente) e delega ao parser universal.
 * @param {string | null | undefined} reportPath
 * @param {{
 *   repositoryRoot?: string | null | undefined,
 *   normalizePath?: (p: string) => string,
 *   resolveClassnameFile?: ((classname: string) => string | null) | null,
 *   resolvePackageFile?: ((pkg: string) => string | null) | null,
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
