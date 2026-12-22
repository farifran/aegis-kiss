import { fileURLToPath } from 'node:url';

function normalizeEventFile(rawFile) {
  if (typeof rawFile !== 'string') return '';
  if (!rawFile.startsWith('file://')) return rawFile;
  try {
    return fileURLToPath(rawFile);
  } catch {
    // URL file:// malformada não derruba o reporter: preserva o valor cru.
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
  yield `${JSON.stringify({ schema: 'aegis.test_report.v1', tests }, null, 2)}\n`;
}
