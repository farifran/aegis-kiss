import { fileURLToPath } from 'node:url';

function normalizeEventFile(rawFile) {
  if (typeof rawFile !== 'string') return '';
  if (!rawFile.startsWith('file://')) return rawFile;
  try {
    return fileURLToPath(rawFile);
  } catch {
    // file:///tmp/... não é caminho Windows; o pathname POSIX continua sendo o relatório.
    try {
      const url = new URL(rawFile);
      if (url.protocol === 'file:') return decodeURIComponent(url.pathname);
    } catch {
      // URL file:// malformada não derruba o reporter: preserva o valor cru.
    }
    return rawFile;
  }
}

function resolveTestEventStatus(type, data) {
  if (data?.skip) return 'skipped';
  if (data?.todo) return 'todo';
  return type === 'test:pass' ? 'passed' : 'failed';
}

function trackNestedStart(parentsByFile, file, nesting) {
  if (nesting <= 0) return;
  let levels = parentsByFile.get(file);
  if (!levels) {
    levels = new Set();
    parentsByFile.set(file, levels);
  }
  levels.add(nesting - 1);
}

function toLeafTestEntry(parentsByFile, { type, data, file, nesting }) {
  const hadChildren = parentsByFile.get(file)?.delete(nesting) ?? false;
  if (hadChildren || data?.details?.type === 'suite') return null;
  const title = typeof data?.name === 'string' ? data.name : '';
  return { file, title, status: resolveTestEventStatus(type, data) };
}

function emptySummary() {
  return { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0 };
}

export function summarizeTests(tests) {
  const summary = emptySummary();
  if (!Array.isArray(tests)) return summary;
  for (const test of tests) {
    summary.total += 1;
    const status = test?.status;
    if (status === 'passed') summary.passed += 1;
    else if (status === 'failed') summary.failed += 1;
    else if (status === 'skipped') summary.skipped += 1;
    else if (status === 'todo') summary.todo += 1;
    // status desconhecido conta apenas no total.
  }
  return summary;
}

export default async function* reporter(source) {
  const parentsByFile = new Map();
  const tests = [];
  for await (const { type, data } of source) {
    const file = normalizeEventFile(data?.file);
    const nesting = typeof data?.nesting === 'number' ? data.nesting : 0;
    if (type === 'test:start') {
      trackNestedStart(parentsByFile, file, nesting);
      continue;
    }
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const entry = toLeafTestEntry(parentsByFile, { type, data, file, nesting });
    if (entry) tests.push(entry);
  }
  yield `${JSON.stringify({ schema: 'aegis.test_report.v1', tests, summary: summarizeTests(tests) }, null, 2)}\n`;
}
