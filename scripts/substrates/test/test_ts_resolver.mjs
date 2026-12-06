import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { buildDemandBrief } from '../../lib/brief_renderer.mjs';
import { createWorkspaceTsResolver } from '../../lib/ts_resolver.mjs';
import { observeWorkspace } from '../../lib/workspace_observer.mjs';

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function makeInMemoryWorkspace(filesByPath) {
  const observedTextPaths = Object.keys(filesByPath).sort();
  const sourceBytesByPath = new Map(
    observedTextPaths.map((p) => [p, Buffer.from(filesByPath[p], 'utf8')]),
  );
  return { observedTextPaths, sourceBytesByPath };
}

function writeTempRepo(filesByPath) {
  const root = mkdtempSync(resolve(tmpdir(), 'aegis-ts-resolver-'));
  for (const [relPath, content] of Object.entries(filesByPath)) {
    const abs = resolve(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return root;
}

log('[CTDD TEST] Starting TS Semantic Resolver Test Suite...');

// 1. Homônimos entre arquivos irmãos, variáveis locais e propriedades desconexas são rejeitados
{
  const ws = makeInMemoryWorkspace({
    'src/api/sync.ts': [
      'export const config = { runtime: "edge" };',
      'export default async function handler(req: unknown) { return req; }',
      'export function storeKey(key: string) { return key; }',
    ].join('\n'),
    'src/api/analyze.ts': [
      'export const config = { runtime: "nodejs" };',
      'export default async function handler(req: unknown) { return config.runtime + String(req); }',
    ].join('\n'),
    'src/api/security.ts': [
      'export function readBucket(opts: { storeKey: string; config: number }) {',
      '  const { storeKey } = opts;',
      '  return storeKey + String(opts.config);',
      '}',
    ].join('\n'),
    'src/services/client.ts': [
      'import { storeKey } from "../api/sync";',
      'export function saveSession(k: string) {',
      '  return storeKey(k);',
      '}',
    ].join('\n'),
  });
  const resolver = createWorkspaceTsResolver({ ...ws, snapshotDigest: 'snap-1' });
  assert.ok(resolver);

  assert.deepEqual(resolver.findReferenceLines('config', 'src/api/sync.ts', 'src/api/analyze.ts'), []);
  assert.deepEqual(resolver.findReferenceLines('handler', 'src/api/sync.ts', 'src/api/analyze.ts'), []);
  assert.deepEqual(resolver.findReferenceLines('storeKey', 'src/api/sync.ts', 'src/api/security.ts'), []);
  assert.deepEqual(resolver.findReferenceLines('config', 'src/api/sync.ts', 'src/api/security.ts'), []);
  assert.deepEqual(resolver.findReferenceLines('storeKey', 'src/api/sync.ts', 'src/services/client.ts'), [1, 3]);
  log('  PASS: Homonyms (sibling exports, local destructuring, unrelated props) rejected while true callers preserved');
}

// 2. Barrel re-exports, imports com alias (local wrapper homônimo), namespace import e shorthand property
{
  const ws = makeInMemoryWorkspace({
    'src/crypto.ts': [
      'export function encrypt(raw: string): string { return raw; }',
      'export function decrypt(raw: string): string { return raw; }',
    ].join('\n'),
    'src/barrel/index.ts': [
      'export { encrypt, decrypt } from "../crypto";',
    ].join('\n'),
    'src/worker.ts': [
      'import { encrypt as encryptText } from "./barrel";',
      'async function encrypt(payload: unknown): Promise<string> {',
      '  return encryptText(JSON.stringify(payload));',
      '}',
      'export const api = { encrypt };',
    ].join('\n'),
    'src/consumer.ts': [
      'import * as cryptoMod from "./crypto";',
      'import { decrypt } from "./barrel";',
      'export function run(x: string) {',
      '  const box = { decrypt };',
      '  return cryptoMod.encrypt(box.decrypt(x));',
      '}',
    ].join('\n'),
  });
  const resolver = createWorkspaceTsResolver({ ...ws, snapshotDigest: 'snap-2' });
  assert.ok(resolver);

  // Em worker.ts: L1 (import) e L3 (chamada via alias encryptText), NÃO L2 nem L5 (wrapper local homônimo)
  assert.deepEqual(resolver.findReferenceLines('encrypt', 'src/crypto.ts', 'src/worker.ts'), [1, 3]);
  // Em consumer.ts: L5 (namespace property access cryptoMod.encrypt)
  assert.deepEqual(resolver.findReferenceLines('encrypt', 'src/crypto.ts', 'src/consumer.ts'), [5]);
  // Em consumer.ts: L2 (barrel import) e L4 (shorthand property { decrypt })
  assert.deepEqual(resolver.findReferenceLines('decrypt', 'src/crypto.ts', 'src/consumer.ts'), [2, 4]);
  // Arquivo definidor upstream (src/crypto.ts) não é reportado como chamador do barrel (src/barrel/index.ts)
  assert.deepEqual(resolver.findReferenceLines('encrypt', 'src/barrel/index.ts', 'src/crypto.ts'), []);
  log('  PASS: Barrel re-exports, aliased imports vs local wrapper homonym, namespace access and shorthand props verified');
}

// 3. Aliases de path do tsconfig.json + projeto JS puro sem tsconfig + fallback fail-open fora de TS/JS (.py)
{
  const tsAliasRepo = writeTempRepo({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@core/*': ['src/core/*'] },
      },
    }),
    'src/core/ledger.ts': 'export function postEntry(cents: number) { return cents; }\n',
    'src/app/checkout.ts': [
      'import { postEntry } from "@core/ledger";',
      'export function pay(v: number) { return postEntry(v); }',
    ].join('\n'),
    'src/app/unrelated.ts': 'export function postEntry(x: string) { return x; }\n',
  });
  try {
    const obs = observeWorkspace(tsAliasRepo, {});
    const brief = buildDemandBrief({
      repositoryRoot: tsAliasRepo,
      intent: 'alterar src/core/ledger.ts',
      workspaceObservation: obs,
      explicitTargetPaths: ['src/core/ledger.ts'],
    });
    const caller = brief.directCallers.find((c) => c.symbol === 'postEntry' && c.definedIn === 'src/core/ledger.ts');
    assert.ok(caller, 'Expected tsconfig path alias caller to be resolved');
    assert.deepEqual(caller.locations, ['src/app/checkout.ts:L1', 'src/app/checkout.ts:L2']);
  } finally {
    rmSync(tsAliasRepo, { recursive: true, force: true });
  }

  const pureJsRepo = writeTempRepo({
    'src/math.mjs': 'export function computeRate(x) { return x * 2; }\n',
    'src/caller.mjs': 'import { computeRate } from "./math.mjs";\nexport const out = computeRate(4);\n',
    'src/homonym.mjs': 'function computeRate(x) { return x; }\nexport const local = computeRate(1);\n',
  });
  try {
    const obs = observeWorkspace(pureJsRepo, {});
    const brief = buildDemandBrief({
      repositoryRoot: pureJsRepo,
      intent: 'revisar src/math.mjs',
      workspaceObservation: obs,
      explicitTargetPaths: ['src/math.mjs'],
    });
    const caller = brief.directCallers.find((c) => c.symbol === 'computeRate' && c.definedIn === 'src/math.mjs');
    assert.ok(caller, 'Expected pure JS caller without tsconfig to be resolved');
    assert.deepEqual(caller.locations, ['src/caller.mjs:L1', 'src/caller.mjs:L2']);
  } finally {
    rmSync(pureJsRepo, { recursive: true, force: true });
  }

  const pyRepo = writeTempRepo({
    'src/calc.py': 'def compute_score(x):\n    return x + 1\n',
    'src/runner.py': 'from calc import compute_score\nresult = compute_score(5)\n',
  });
  try {
    const obs = observeWorkspace(pyRepo, {});
    const brief = buildDemandBrief({
      repositoryRoot: pyRepo,
      intent: 'revisar src/calc.py',
      workspaceObservation: obs,
      explicitTargetPaths: ['src/calc.py'],
    });
    const caller = brief.directCallers.find((c) => c.symbol === 'compute_score' && c.definedIn === 'src/calc.py');
    assert.ok(caller, 'Expected non-TS (.py) fallback to preserve lexical callers');
    assert.deepEqual(caller.locations, ['src/runner.py:L1', 'src/runner.py:L2']);
  } finally {
    rmSync(pyRepo, { recursive: true, force: true });
  }
  log('  PASS: tsconfig paths, pure JS without tsconfig, and non-TS (.py) fail-open fallback verified');
}

log('[CTDD TEST] All TS Semantic Resolver tests passed successfully!');
