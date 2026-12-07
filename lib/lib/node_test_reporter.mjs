import { fileURLToPath } from 'node:url';

export default async function* reporter(source) {
  const parentsByFile = new Map();
  const tests = [];
  for await (const { type, data } of source) {
    const rawFile = typeof data?.file === 'string' ? data.file : '';
    const file = rawFile.startsWith('file://') ? fileURLToPath(rawFile) : rawFile;
    const nesting = typeof data?.nesting === 'number' ? data.nesting : 0;
    if (type === 'test:start') {
      if (nesting > 0) {
        if (!parentsByFile.has(file)) parentsByFile.set(file, new Set());
        parentsByFile.get(file).add(nesting - 1);
      }
    } else if (type === 'test:pass' || type === 'test:fail') {
      const hadChildren = parentsByFile.get(file)?.delete(nesting) ?? false;
      if (hadChildren || data?.details?.type === 'suite') continue;
      const status = data?.skip ? 'skipped' : (data?.todo ? 'todo' : (type === 'test:pass' ? 'passed' : 'failed'));
      tests.push({ file, title: typeof data?.name === 'string' ? data.name : '', status });
    }
  }
  yield `${JSON.stringify({ schema: 'aegis.test_report.v1', tests }, null, 2)}\n`;
}
