import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildNextResponse } from '../../../lib/flow_control.mjs';
import { parseGateEvents } from '../../../lib/gate_event.mjs';
import { createCalcTsRepo as createSchemaRepo, humanEnvFor, runAegisCli } from '../_helpers.mjs';

function runNext(repo) {
  const res = runAegisCli(repo, ['next', '--json'], humanEnvFor(repo));
  assert.equal(res.status, 0, res.stderr);
  return { payload: JSON.parse(res.stdout), raw: res.stdout };
}

function fillTemplate(template) {
  const decision = JSON.parse(JSON.stringify(template));
  decision.scope = ['Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.'];
  decision.authorizedFiles = ['src/calc.ts', 'src/calc.test.ts'];
  decision.outOfScope = ['Documentação externa'];
  decision.decisions = ['Manter zero dependências externas.'];
  // V2a: template sem risk; omitido = normal
  decision.scenarios = [
    ['main', 'valor positivo', 'valor positivo finito', 'calculateTax é chamado', 'retorna 10% do valor'],
    ['boundary', 'valor negativo', 'valor negativo ou NaN', 'calculateTax é chamado', 'retorna zero'],
  ];
  return decision;
}

test('AC-1: next expõe template do Decision sem prosa de regras (Fase 3)', () => {
  const repo = createSchemaRepo('aegis-schema-ac1-');
  try {
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    const { payload, raw } = runNext(repo);
    assert.deepEqual(payload.expected, { schema: 'aegis.contract_semantics.v1', format: 'compact', path: '.harness/runtime/decision.json' });
    assert.ok(payload.decisionSchema && typeof payload.decisionSchema === 'object');
    const { template } = payload.decisionSchema;
    assert.equal('rules' in payload.decisionSchema, false, 'rules em prosa removidas na Fase 3');
    assert.deepEqual(Object.keys(template), ['authorizedFiles', 'scope', 'outOfScope', 'decisions', 'scenarios'], 'V2a: ordem = pensamento, risco omitido');
    assert.ok(Array.isArray(template.scope) && template.scope.length > 0);
    assert.deepEqual(template.authorizedFiles, ['src/<arquivo>', '<novo>:novo'], 'template ensina :novo');
    assert.deepEqual(template.outOfScope, ['<não mexer>'], 'template provoca outOfScope contra scope creep');
    assert.deepEqual(template.decisions, ['<decisão>', '<rollback/métrica/invariante>'], 'decisions provocada, compromisso selado');
    assert.equal('risk' in template, false, 'V2a: risco omitido = normal, só high escala');
    assert.ok(Array.isArray(template.scenarios) && template.scenarios.length >= 2);
    assert.deepEqual(template.scenarios[0].slice(0, 2), ['main', '<fluxo>']);
    assert.equal(template.scenarios[1][0], 'failure|boundary|invariant', 'kind tipado, invariant é saída legítima');
    assert.equal(Buffer.byteLength(JSON.stringify(template), 'utf8'), 306, 'template V2a = 306 B (uma vez por sessão)');
    for (const scenario of template.scenarios) {
      assert.ok(Array.isArray(scenario) && scenario.length === 5);
      assert.ok(scenario.every((field) => typeof field === 'string'));
    }
    for (const forbidden of ['authorizedPaths', 'contractSemanticDigest', 'contractDigest', 'baseCommitSha']) {
      assert.equal(JSON.stringify(template).includes(forbidden), false, `template não pode incluir derivado ${forbidden}`);
    }
    assert.equal(runNext(repo).raw, raw, 'next deve ser determinístico');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: Decision derivado do template passa por apply sem adivinhação', () => {
  const repo = createSchemaRepo('aegis-schema-ac2-');
  try {
    const env = humanEnvFor(repo);
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    const { payload } = runNext(repo);
    const decision = fillTemplate(payload.decisionSchema.template);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(decision, null, 2)}\n`);
    const applied = runAegisCli(repo, ['apply', '--json'], env);
    assert.equal(applied.status, 0, applied.stderr);
    const appliedPayload = JSON.parse(applied.stdout);
    assert.equal(appliedPayload.ok, true);
    assert.equal(appliedPayload.code, 'CONTRACT_APPLIED');
    const contractJsonPath = resolve(repo, '.harness/runtime/contract.json');
    assert.equal(existsSync(contractJsonPath), true);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract.md')), true);
    const canonicalBefore = readFileSync(contractJsonPath, 'utf8');

    const withExtra = JSON.parse(JSON.stringify(decision));
    withExtra.authorizedFiles[0] = { path: 'src/calc.ts', reason: 'extra' };
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(withExtra, null, 2)}\n`);
    const blocked = runAegisCli(repo, ['apply', '--json'], env);
    assert.equal(blocked.status, 1);
    const blockedPayload = JSON.parse(blocked.stdout);
    assert.equal(blockedPayload.code, 'CONTRACT_INVALID');
    assert.equal(blockedPayload.diagnostics[0].evidence.field, '/authorizedFiles/0/reason');
    assert.equal(readFileSync(contractJsonPath, 'utf8'), canonicalBefore);
    const events = parseGateEvents(blocked.stderr);
    assert.equal(events.length, 1);
    assert.equal(events[0].command, 'apply');
    assert.equal(events[0].code, 'CONTRACT_INVALID');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: decisionSchema é nulo fora do pedido de contrato e não grava runtime', () => {
  const idle = buildNextResponse({
    snapshot: { state: 'IDLE', nextAction: { kind: 'generate_brief', command: './aegis brief "<demanda>"', reason: 'brief' }, allowedWrites: [] },
    errors: [],
  });
  assert.equal(idle.expected, null);
  assert.equal(idle.decisionSchema, null);
  const seal = buildNextResponse({
    snapshot: { state: 'SEAL_REQUIRED', nextAction: { kind: 'human_seal', command: './aegis verify-contract', reason: 'selo' }, allowedWrites: [] },
    errors: [],
  });
  assert.equal(seal.decisionSchema, null);
  const done = buildNextResponse({
    snapshot: { state: 'READY_TO_COMMIT', nextAction: { kind: 'complete', command: null, reason: 'ok' }, allowedWrites: [] },
    errors: [],
  });
  assert.equal(done.decisionSchema, null);

  const repo = createSchemaRepo('aegis-schema-ac3-');
  try {
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    const before = readdirSync(resolve(repo, '.harness/runtime')).sort();
    const { payload, raw } = runNext(repo);
    assert.ok(payload.decisionSchema);
    assert.ok(Buffer.byteLength(raw) < 4096, `next payload muito grande: ${Buffer.byteLength(raw)}`);
    assert.deepEqual(readdirSync(resolve(repo, '.harness/runtime')).sort(), before, 'next não pode gravar runtime');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
