import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const { importContacts } = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);
test('normalize dedupe errors with original lines', () => {
  const text = ['name,email,tag', '  Ana   Maria , ANA@X.com , vip  gold ', '', 'Bob,bob@x.com,', 'Ana Clone,ana@x.com,outra', ',sem-nome@x.com,x', 'Eva,email-invalido,x', 'So,dois@x.com'].join('\n');
  const r = importContacts(text);
  assert.deepEqual(r.contacts, [
    { name: 'Ana Maria', email: 'ana@x.com', tag: 'vip gold' },
    { name: 'Bob', email: 'bob@x.com', tag: '' },
  ]);
  assert.equal(r.duplicates, 1);
  assert.deepEqual(r.errors, [
    { line: 6, reason: 'invalid_name' },
    { line: 7, reason: 'invalid_email' },
    { line: 8, reason: 'invalid_fields' },
  ]);
});
test('header strict and empty body', () => {
  assert.throws(() => importContacts('email,name,tag\nAna,ana@x.com,vip'), RangeError);
  assert.throws(() => importContacts('name, email,tag\nAna,ana@x.com,vip'), RangeError);
  assert.deepEqual(importContacts('name,email,tag'), { contacts: [], errors: [], duplicates: 0 });
  const r = importContacts('name,email,tag\nA,a@b.co,\nB,a@b.co,\nC,a@b.co,');
  assert.equal(r.contacts.length, 1); assert.equal(r.duplicates, 2);
});
