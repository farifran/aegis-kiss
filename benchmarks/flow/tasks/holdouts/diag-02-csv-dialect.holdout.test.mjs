import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

test('holdout: parses RFC-4180 quoted fields with embedded newlines, delimiters, and escaped quotes', () => {
  const csv = [
    'id,name,notes',
    '1,"Silva, Ana","line1\nline2 with ""quotes"""',
    '2,"""""","trailing\r\ncrlf"',
    '',
  ].join('\n');
  const parsed = mod.parseCsvRecords(csv);
  assert.deepEqual(parsed.headers, ['id', 'name', 'notes']);
  assert.equal(parsed.rows.length, 2);
  assert.deepEqual(parsed.rows[0], {
    id: '1',
    name: 'Silva, Ana',
    notes: 'line1\nline2 with "quotes"',
  });
  assert.deepEqual(parsed.rows[1], {
    id: '2',
    name: '""',
    notes: 'trailing\r\ncrlf',
  });
});

test('holdout: supports custom semicolon and tab delimiters and strips UTF-8 BOM', () => {
  const semi = '\uFEFFcode;label;desc\r\nA1;"x;y";"ok"\r\n';
  const resSemi = mod.parseCsvRecords(semi, { delimiter: ';' });
  assert.deepEqual(resSemi.headers, ['code', 'label', 'desc']);
  assert.deepEqual(resSemi.rows, [{ code: 'A1', label: 'x;y', desc: 'ok' }]);

  const tsv = 'k\tv\n1\t"a\tb"\n';
  const tokens = mod.tokenizeCsv(tsv, { delimiter: '\t' });
  assert.deepEqual(tokens, [['k', 'v'], ['1', 'a\tb']]);
});

test('holdout: rejects invalid delimiters with RangeError', () => {
  for (const bad of ['', '::', '"', '\n', '\r', 42]) {
    assert.throws(() => mod.tokenizeCsv('a,b\n1,2', { delimiter: bad }), RangeError);
  }
});

test('holdout: rejects unclosed quotes and unexpected characters after closing quote with CsvParseError', () => {
  assert.throws(
    () => mod.parseCsvRecords('a,b\n1,"unterminated\nline2'),
    (err) => err instanceof mod.CsvParseError && err.code === 'UNCLOSED_QUOTE' && err.line >= 2,
  );
  assert.throws(
    () => mod.parseCsvRecords('a,b\n1,"ok"junk'),
    (err) => err instanceof mod.CsvParseError && err.code === 'UNEXPECTED_QUOTE' && err.line === 2,
  );
});

test('holdout: empty input returns empty headers and rows without ghost records', () => {
  assert.deepEqual(mod.parseCsvRecords(''), { headers: [], rows: [] });
  const onlyTrailing = mod.parseCsvRecords('a,b\r\n1,2\r\n');
  assert.equal(onlyTrailing.rows.length, 1);
});
