import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { buildNextResponse } from '../../../lib/flow_control.mjs';
import { parseGateEvents } from '../../../lib/gate_event.mjs';
import { humanEnvFor, initGitRepo, runAegisCli } from '../_helpers.mjs';

function createSchemaRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/calc.ts'), 'export function calculateTax(amount: number): number {\n  if (!Number.isFinite(amount) || amount < 0) return 0;\n  return amount * 0.1;\n}\n');
  writeFileSync(resolve(repo, 'src/calc.test.ts'), 'export const ok = true;\n');
  initGitRepo(repo);
  return repo;
}

function runNext(repo) {
  const res = runAegisCli(repo, ['next', '--json'], humanEnvFor(repo));
  assert.equal(res.status, 0, res.stderr);
  return { payload: JSON.parse(res.stdout), raw: res.stdout };
}

function fillTemplate(template) {
  const decision = JSON.parse(JSON.stringify(template));
  decision.scope = ['Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.'];
  decision.authorizedFiles = [
    { path: 'src/calc.ts', isNew: false },
    { path: 'src/calc.test.ts', isNew: false },
  ];
  decision.outOfScope = ['Documentação externa'];
  decision.decisions = ['Manter zero dependências externas.'];
  decision.risk = 'normal';
  decision.scenarios = [
    { id: 'AC-1', title: 'valor positivo', given: 'valor positivo finito', when: 'calculateTax é chamado', then: 'retorna 10% do valor' },
    { id: 'AC-2', title: 'valor negativo', given: 'valor negativo ou NaN', when: 'calculateTax é chamado', then: 'retorna zero' },
  ];
  return decision;
}

test('AC-1: next expõe template e regras exatas do Decision', () => {
  const repo = createSchemaRepo('aegis-schema-ac1-');
  try {
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    const { payload, raw } = runNext(repo);
    assert.deepEqual(payload.expected, { schema: 'aegis.contract_semantics.v1', path: '.harness/runtime/decision.json' });
    assert.ok(payload.decisionSchema && typeof payload.decisionSchema === 'object');
    const { template, rules } = payload.decisionSchema;
    assert.deepEqual(Object.keys(template), ['schema', 'scope', 'authorizedFiles', 'outOfScope', 'decisions', 'risk', 'scenarios']);
    assert.equal(template.schema, 'aegis.contract_semantics.v1');
    assert.ok(Array.isArray(template.scope) && template.scope.length > 0);
    assert.equal(template.authorizedFiles.length, 1);
    assert.deepEqual(Object.keys(template.authorizedFiles[0]), ['path', 'isNew']);
    assert.equal(typeof template.authorizedFiles[0].path, 'string');
    assert.equal(typeof template.authorizedFiles[0].isNew, 'boolean');
    assert.ok(Array.isArray(template.scenarios) && template.scenarios.length >= 2);
    for (const scenario of template.scenarios) {
      assert.deepEqual(Object.keys(scenario), ['id', 'title', 'given', 'when', 'then']);
      assert.match(scenario.id, /^AC-\d+$/u);
    }
    assert.ok(Array.isArray(rules) && rules.length >= 3);
    assert.ok(rules.some((rule) => rule.includes('authorizedFiles') && rule.includes('sem campos extras')));
    assert.ok(rules.some((rule) => rule.includes('scenarios') && rule.includes('sem campos extras')));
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
    withExtra.authorizedFiles[0].reason = 'extra';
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
