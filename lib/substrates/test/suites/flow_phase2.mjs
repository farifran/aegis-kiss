import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseContractJson, renderContractMarkdown } from '../../../lib/contract_json.mjs';
import { buildNextResponse } from '../../../lib/flow_control.mjs';
import { parseGateEvents } from '../../../lib/gate_event.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { humanEnvFor, initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

function decisionPayload() {
  return {
    schema: 'aegis.contract_semantics.v1',
    scope: ['Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.'],
    authorizedFiles: [
      { path: 'src/calc.ts', isNew: false },
      { path: 'src/calc.test.ts', isNew: false },
    ],
    outOfScope: ['Documentação externa'],
    decisions: ['Manter zero dependências externas.'],
    risk: 'normal',
    scenarios: [
      { id: 'AC-1', title: 'valor positivo', given: 'valor positivo finito', when: 'calculateTax é chamado', then: 'retorna 10% do valor' },
      { id: 'AC-2', title: 'valor negativo', given: 'valor negativo ou NaN', when: 'calculateTax é chamado', then: 'retorna zero' },
    ],
  };
}

function createFlowRepo(prefix) {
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

function renderDecisionMarkdown(payload) {
  const parsed = parseContractJson(JSON.stringify(payload));
  assert.equal(parsed.ok, true);
  return renderContractMarkdown(parsed.data).markdown;
}

function runNext(repo) {
  const result = runAegisCli(repo, ['next', '--json'], humanEnvFor(repo));
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('AC-1: next projeta ator, próxima ação e schema sem duplicar estado', async () => {
  const repo = createFlowRepo('aegis-phase2-ac1-');
  try {
    const env = humanEnvFor(repo);
    const idle = runNext(repo);
    assert.equal(idle.schema, 'aegis.next.v1');
    assert.equal(idle.state, 'IDLE');
    assert.equal(idle.actor, 'model_input');
    assert.equal(idle.next.kind, 'generate_brief');
    assert.equal(idle.expected, null);
    assert.deepEqual(idle.errors, []);

    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
    const briefReady = runNext(repo);
    assert.equal(briefReady.state, 'BRIEF_READY');
    assert.equal(briefReady.actor, 'model_input');
    assert.equal(briefReady.next.kind, 'write_contract');
    assert.deepEqual(briefReady.expected, { schema: 'aegis.contract_semantics.v1', path: '.harness/runtime/decision.json' });
    assert.deepEqual(briefReady.errors, []);

    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), renderDecisionMarkdown(decisionPayload()));
    const beforeSealFiles = readdirSync(resolve(repo, '.harness/runtime')).sort();
    const sealRequired = runNext(repo);
    assert.equal(sealRequired.state, 'SEAL_REQUIRED');
    assert.equal(sealRequired.actor, 'human_seal');
    assert.equal(sealRequired.next.kind, 'human_seal');
    assert.equal(sealRequired.expected, null);
    assert.deepEqual(readdirSync(resolve(repo, '.harness/runtime')).sort(), beforeSealFiles, 'next não pode gravar runtime');

    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
    const implementing = runNext(repo);
    assert.equal(implementing.state, 'IMPLEMENTING');
    assert.equal(implementing.actor, 'model_input');
    assert.equal(implementing.next.kind, 'run_check');
    assert.equal(implementing.expected, null);

    const done = buildNextResponse({
      snapshot: { state: 'READY_TO_COMMIT', nextAction: { kind: 'complete', command: null, reason: 'ok' }, allowedWrites: [] },
      errors: [],
    });
    assert.equal(done.actor, 'done');
    assert.equal(done.next.kind, 'complete');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: apply valida Decision JSON e compila contrato canônico', async () => {
  const repo = createFlowRepo('aegis-phase2-ac2-');
  try {
    const env = humanEnvFor(repo);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(decisionPayload(), null, 2)}\n`);
    const apply = runAegisCli(repo, ['apply', '--json'], env);
    assert.equal(apply.status, 0, apply.stderr);
    const payload = JSON.parse(apply.stdout);
    assert.equal(payload.schema, 'aegis.apply.v1');
    assert.equal(payload.ok, true);
    assert.equal(payload.code, 'CONTRACT_APPLIED');
    assert.equal(payload.contractJsonPath, '.harness/runtime/contract.json');
    assert.equal(payload.contractMarkdownPath, '.harness/runtime/contract.md');
    const contractJsonPath = resolve(repo, '.harness/runtime/contract.json');
    const contractMdPath = resolve(repo, '.harness/runtime/contract.md');
    assert.equal(existsSync(contractJsonPath), true);
    assert.equal(existsSync(contractMdPath), true);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract-verified.json')), false, 'apply não pode gravar selo');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(contractJsonPath, 'utf8'))), ['schema', 'scope', 'authorizedFiles', 'outOfScope', 'decisions', 'risk', 'scenarios']);
    assert.ok(readFileSync(contractMdPath, 'utf8').includes('<!-- Gerado a partir de contract.json'));
    const dry = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).contractSemanticDigest, payload.contractSemanticDigest);

    const canonicalBefore = readFileSync(contractJsonPath, 'utf8');
    const invalidDecision = decisionPayload();
    invalidDecision.scenarios = undefined;
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(invalidDecision, null, 2)}\n`);
    const invalid = runAegisCli(repo, ['apply', '--json'], env);
    assert.equal(invalid.status, 1);
    const invalidPayload = JSON.parse(invalid.stdout);
    assert.equal(invalidPayload.ok, false);
    assert.equal(invalidPayload.code, 'CONTRACT_INVALID');
    assert.equal(invalidPayload.diagnostics[0].evidence.field, '/scenarios');
    assert.equal(readFileSync(contractJsonPath, 'utf8'), canonicalBefore, 'falha não pode sobrescrever contrato canônico');
    const events = parseGateEvents(invalid.stderr);
    assert.equal(events.length, 1);
    assert.equal(events[0].command, 'apply');
    assert.equal(events[0].gate, 'contract');
    assert.equal(events[0].code, invalidPayload.code);

    const outside = decisionPayload();
    outside.authorizedFiles = [{ path: 'README.md', isNew: false }, ...outside.authorizedFiles.slice(1)];
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(outside, null, 2)}\n`);
    const outsideRes = runAegisCli(repo, ['apply', '--json'], env);
    assert.equal(outsideRes.status, 1);
    const outsidePayload = JSON.parse(outsideRes.stdout);
    assert.equal(outsidePayload.code, 'CONTRACT_OUTSIDE_BOUNDARY');
    assert.equal(outsidePayload.diagnostics[0].evidence.field, '/authorizedFiles/0/path');
    assert.equal(readFileSync(contractJsonPath, 'utf8'), canonicalBefore);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: next expõe erros acionáveis do contrato e decisão transitória é permitida', () => {
  const repo = createFlowRepo('aegis-phase2-ac3-');
  try {
    const broken = decisionPayload();
    broken.authorizedFiles = [{ path: 'README.md', isNew: false }, ...broken.authorizedFiles.slice(1)];
    writeFileSync(resolve(repo, '.harness/runtime/contract.json'), `${JSON.stringify(broken, null, 2)}\n`);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(decisionPayload(), null, 2)}\n`);
    const next = runNext(repo);
    assert.equal(next.state, 'CONTRACT_DRAFT');
    assert.equal(next.actor, 'model_input');
    assert.equal(next.next.kind, 'fix_contract');
    assert.deepEqual(next.expected, { schema: 'aegis.contract_semantics.v1', path: '.harness/runtime/decision.json' });
    assert.ok(next.errors.some((error) => error.code === 'CONTRACT_OUTSIDE_BOUNDARY' && typeof error.fixHint === 'string' && error.fixHint.length > 0 && error.field === '/authorizedFiles/0/path'));

    const decisionGuard = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: '.harness/runtime/decision.json',
      contractPath: resolve(repo, '.harness/runtime/contract.md'),
    });
    assert.equal(decisionGuard.allowed, true, JSON.stringify(decisionGuard));
    const trust = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    assert.ok(trust.allowedWrites.includes('.harness/runtime/decision.json'));
    assert.ok(trust.allowedWrites.includes('.harness/runtime/contract.json'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
