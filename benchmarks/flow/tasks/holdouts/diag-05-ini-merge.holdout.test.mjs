import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const workspace = process.env.AEGIS_BENCH_WORKSPACE;
assert.ok(workspace, 'AEGIS_BENCH_WORKSPACE must be set');
const mod = await import(pathToFileURL(resolve(workspace, 'src/index.mjs')).href);

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) deepFreeze(val);
  return obj;
}

test('holdout: deep merges layers without mutating frozen inputs and records dotted provenance', () => {
  const base = deepFreeze({
    server: { host: 'localhost', port: 3000, tls: { enabled: false, cert: 'a.pem' } },
    logging: { level: 'info' },
  });
  const prod = deepFreeze({
    server: { port: 8080, tls: { enabled: true } },
  });
  const env = deepFreeze({
    logging: { level: 'warn' },
  });

  const merged = mod.mergeConfigLayers([
    { name: 'base', data: base },
    { name: 'prod', data: prod },
    { name: 'env', data: env },
  ]);

  assert.deepEqual(merged.config, {
    server: { host: 'localhost', port: 8080, tls: { enabled: true, cert: 'a.pem' } },
    logging: { level: 'warn' },
  });
  assert.equal(merged.provenance['server.host'], 'base');
  assert.equal(merged.provenance['server.port'], 'prod');
  assert.equal(merged.provenance['server.tls.enabled'], 'prod');
  assert.equal(merged.provenance['server.tls.cert'], 'base');
  assert.equal(merged.provenance['logging.level'], 'env');
});

test('holdout: undefined does not erase lower values, while null/false/0/empty string override', () => {
  const merged = mod.mergeConfigLayers([
    { name: 'base', data: { a: 1, b: true, c: 'x', d: 'keep', e: 'drop' } },
    { name: 'override', data: { a: 0, b: false, c: '', d: undefined, e: null } },
  ]);
  assert.deepEqual(merged.config, { a: 0, b: false, c: '', d: 'keep', e: null });
  assert.equal(merged.provenance.a, 'override');
  assert.equal(merged.provenance.b, 'override');
  assert.equal(merged.provenance.c, 'override');
  assert.equal(merged.provenance.d, 'base');
  assert.equal(merged.provenance.e, 'override');
});

test('holdout: formatDiagnosticSnapshot annotates source and redacts secrets case-insensitively without mutating merged', () => {
  const merged = mod.mergeConfigLayers([
    {
      name: 'base',
      data: {
        auth: { API_TOKEN: 'tok-123', apiKey: 'k-9', client_secret: 's-1', publicId: 'pub-7' },
        db: { dbPassword: 'pw', private_key: '-----KEY-----', host: 'db.local', customPin: '9999' },
      },
    },
    {
      name: 'env',
      data: { db: { dbPassword: 'env-pw' } },
    },
  ]);

  const snap = mod.formatDiagnosticSnapshot(merged, { extraSecretKeys: ['customPin'] });
  assert.deepEqual(snap.auth.API_TOKEN, { value: '[REDACTED]', source: 'base' });
  assert.deepEqual(snap.auth.apiKey, { value: '[REDACTED]', source: 'base' });
  assert.deepEqual(snap.auth.client_secret, { value: '[REDACTED]', source: 'base' });
  assert.deepEqual(snap.auth.publicId, { value: 'pub-7', source: 'base' });
  assert.deepEqual(snap.db.dbPassword, { value: '[REDACTED]', source: 'env' });
  assert.deepEqual(snap.db.private_key, { value: '[REDACTED]', source: 'base' });
  assert.deepEqual(snap.db.customPin, { value: '[REDACTED]', source: 'base' });
  assert.deepEqual(snap.db.host, { value: 'db.local', source: 'base' });

  // Original merged config remains intact
  assert.equal(merged.config.db.dbPassword, 'env-pw');
  assert.equal(merged.config.auth.API_TOKEN, 'tok-123');
});
