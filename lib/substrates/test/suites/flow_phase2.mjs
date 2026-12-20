import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseContractJson, renderContractMarkdown, toCompactContractAuthoring } from '../../../lib/contract_json.mjs';
import { buildAdaptiveHandoff, buildNextResponse, decideHandoff } from '../../../lib/flow_control.mjs';
import { parseGateEvents } from '../../../lib/gate_event.mjs';
import { validateContractStamp } from '../../../lib/contract_verifier.mjs';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { createCalcTsRepo as createFlowRepo, humanEnvFor, initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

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
    assert.deepEqual(briefReady.expected, { schema: 'aegis.contract_semantics.v1', format: 'compact', path: '.harness/runtime/decision.json' });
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
    assert.deepEqual(next.expected, { schema: 'aegis.contract_semantics.v1', format: 'compact', path: '.harness/runtime/decision.json' });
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


function compactDecisionPayload() {
  return {
    scope: ['Ajustar `calculateTax` em `src/calc.ts` para rejeitar valores negativos (100) na porta `http:8080`.'],
    authorizedFiles: ['src/calc.ts', 'src/calc.test.ts'],
    outOfScope: ['Documentação externa'],
    decisions: ['Manter zero dependências externas.'],
    scenarios: [
      ['valor positivo', 'valor positivo finito', 'calculateTax é chamado', 'retorna 10% do valor'],
      ['valor negativo', 'valor negativo ou NaN', 'calculateTax é chamado', 'retorna zero'],
    ],
  };
}

test('H1 AC-1: autoria compacta expande para o mesmo canônico/digest com menos bytes', () => {
  const verbose = decisionPayload();
  const compact = compactDecisionPayload();
  const parsedVerbose = parseContractJson(JSON.stringify(verbose));
  const parsedCompact = parseContractJson(JSON.stringify(compact));
  assert.equal(parsedVerbose.ok, true, JSON.stringify(parsedVerbose.diagnostics));
  assert.equal(parsedCompact.ok, true, JSON.stringify(parsedCompact.diagnostics));
  assert.deepEqual(parsedCompact.data, parsedVerbose.data);
  assert.deepEqual(toCompactContractAuthoring(parsedVerbose.data), compact);
  const verboseBytes = Buffer.byteLength(JSON.stringify(verbose));
  const compactBytes = Buffer.byteLength(JSON.stringify(compact));
  assert.ok(compactBytes < verboseBytes * 0.75, `compacto ${compactBytes} vs verboso ${verboseBytes}`);
  const bad = parseContractJson(JSON.stringify({ ...compact, scenarios: [['só título'], compact.scenarios[1]] }));
  assert.equal(bad.ok, false);
  assert.equal(bad.diagnostics[0].evidence.field, '/scenarios/0');
});

test('H1 AC-2: apply absorve dry-run/auto-revisão normal, consome decision e sucesso é curto', async () => {
  const repo = createFlowRepo('aegis-h1-apply-');
  try {
    const env = humanEnvFor(repo);
    writeFileSync(resolve(repo, '.harness/runtime/decision.json'), `${JSON.stringify(compactDecisionPayload())}\n`);
    const applied = runAegisCli(repo, ['apply'], env);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(applied.stdout.trim().split('\n').length, 1, applied.stdout);
    assert.match(applied.stdout, /próximo=selo humano/u);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/decision.json')), false, 'decision padrão deve ser consumido');
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract-review.json')), true, 'auto-revisão normal registrada');
    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  const highRepo = createFlowRepo('aegis-h1-high-');
  try {
    const high = { ...compactDecisionPayload(), risk: 'high' };
    writeFileSync(resolve(highRepo, '.harness/runtime/decision.json'), `${JSON.stringify(high)}\n`);
    const applied = runAegisCli(highRepo, ['apply', '--json'], humanEnvFor(highRepo));
    assert.equal(applied.status, 0, applied.stderr);
    const payload = JSON.parse(applied.stdout);
    assert.equal(payload.reviewRecorded, false);
    assert.equal(payload.next, 'independent_review');
    assert.equal(existsSync(resolve(highRepo, '.harness/runtime/contract-review.json')), false);
  } finally {
    rmSync(highRepo, { recursive: true, force: true });
  }
});

test('H3 AC-1: handoff só com contexto grande e sem repetir brief', () => {
  assert.equal(decideHandoff({ contextBytes: null }), 'same_session');
  assert.equal(decideHandoff({ contextBytes: 120_000 }), 'same_session');
  assert.equal(decideHandoff({ contextBytes: 120_001 }), 'handoff');
  const repo = createFlowRepo('aegis-h3-');
  try {
    const env = humanEnvFor(repo);
    writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# BRIEF_MARKER_NAO_REPETIR\n');
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), renderDecisionMarkdown(decisionPayload()));
    const same = runAegisCli(repo, ['handoff', '--context-bytes', '1000', '--json'], env);
    assert.equal(same.status, 0, same.stderr);
    assert.equal(JSON.parse(same.stdout).mode, 'same_session');
    assert.equal(existsSync(resolve(repo, '.harness/runtime/handoff.md')), false);
    const large = runAegisCli(repo, ['handoff', '--context-bytes', '200000', '--json'], env);
    assert.equal(large.status, 0, large.stderr);
    const payload = JSON.parse(large.stdout);
    assert.equal(payload.mode, 'handoff');
    const handoff = readFileSync(resolve(repo, '.harness/runtime/handoff.md'), 'utf8');
    assert.ok(handoff.includes('calculateTax'));
    assert.ok(handoff.includes('export function calculateTax'));
    assert.equal(handoff.includes('BRIEF_MARKER_NAO_REPETIR'), false);
    assert.ok(payload.bytes <= 32_768 + 512, `handoff grande demais: ${payload.bytes}`);
    const built = buildAdaptiveHandoff({ repositoryRoot: repo, contractPath: resolve(repo, '.harness/runtime/contract.md') });
    assert.equal(built.ok, true);
    assert.deepEqual(built.includedPaths, ['src/calc.test.ts', 'src/calc.ts']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('H2 AC-1: close legado faz stage dos autorizados + check + gate staged num comando', async () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-h2-close-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
    writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
    writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\ntest('AC-2: zero', () => { assert.equal(add(4, 0), 4); });\n");
    initGitRepo(repo);
    const env = humanEnvFor(repo);
    const contract = [
      '# Contrato', '', '## Escopo', '- Ajustar `add` em `src/calc.mjs`.', '',
      '## Arquivos', '- `src/calc.mjs`', '- `src/calc.test.mjs`', '',
      '## Decisões', '- Risco: normal', '',
      '## Casos de prova',
      '### AC-1: soma', '- Dado: dois inteiros', '- Quando: add é chamado', '- Então: retorna a soma',
      '### AC-2: zero', '- Dado: inteiro e zero', '- Quando: add é chamado', '- Então: retorna o inteiro', '',
    ].join('\n');
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), contract);
    assert.equal(runAegisCli(repo, ['record-review', 'PASS'], env).status, 0);
    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
    writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); assert.equal(add(-1, 1), 0); });\ntest('AC-2: zero', () => { assert.equal(add(4, 0), 4); });\n");
    const closed = runAegisCli(repo, ['close', '--json'], env);
    assert.equal(closed.status, 0, `${closed.stdout}\n${closed.stderr}`);
    const payload = JSON.parse(closed.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.code, 'CLOSE_PASS');
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' });
    assert.ok(staged.split('\n').includes('src/calc.mjs'), staged);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('JSON-padrão AC-1: migrate-contract converte legado selado preservando digest e selo', async () => {
  const repo = createFlowRepo('aegis-migrate-legacy-');
  try {
    const env = humanEnvFor(repo);
    const legacyMarkdown = renderDecisionMarkdown(decisionPayload()).replace(/^<!--.*-->\n\n/u, '');
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), legacyMarkdown);
    assert.equal(runAegisCli(repo, ['record-review', 'PASS'], env).status, 0);
    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    const stampBefore = JSON.parse(readFileSync(stampPath, 'utf8'));

    const migrated = runAegisCli(repo, ['migrate-contract', '--json'], env);
    assert.equal(migrated.status, 0, migrated.stderr);
    const payload = JSON.parse(migrated.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.code, 'CONTRACT_MIGRATED');
    assert.equal(payload.migrated, true);
    assert.equal(payload.contractSemanticDigest, stampBefore.contractSemanticDigest);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract.json')), true);
    assert.ok(readFileSync(resolve(repo, '.harness/runtime/contract.md'), 'utf8').includes('somente leitura'));
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath: resolve(repo, '.harness/runtime/contract.md'), stampPath }).ok, true, 'selo legado deve seguir válido após migração');

    const again = runAegisCli(repo, ['migrate-contract', '--json'], env);
    assert.equal(again.status, 0, again.stderr);
    const againPayload = JSON.parse(again.stdout);
    assert.equal(againPayload.code, 'CONTRACT_ALREADY_JSON');
    assert.equal(againPayload.migrated, false);
    assert.equal(againPayload.contractSemanticDigest, stampBefore.contractSemanticDigest);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
