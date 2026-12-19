import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  GATE_EVENT_PREFIX,
  GATE_EVENT_SCHEMA,
  buildGateFailureEvent,
  formatGateEvent,
  parseGateEvents,
} from '../../../lib/gate_event.mjs';
import { humanEnvFor, initGitRepo, runAegisCli } from '../_helpers.mjs';

function createGateRepo(prefix) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/a.mjs'), 'export const a = 1;\n');
  writeFileSync(resolve(repo, 'src/a.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-1: a', () => assert.equal(1, 1));\ntest('AC-2: b', () => assert.equal(1, 1));\n");
  initGitRepo(repo);
  return repo;
}

function validContractLines() {
  return [
    '# Contrato',
    '## Escopo',
    '- Alterar `src/a.mjs` para rejeitar valor zero.',
    '## Arquivos',
    '- `src/a.mjs`',
    '- `src/a.test.mjs`',
    '## Casos de prova',
    '### AC-1: valor válido',
    '- Dado: valor positivo',
    '- Quando: a é chamado',
    '- Então: retorna o valor',
    '### AC-2: valor zero',
    '- Dado: valor zero',
    '- Quando: a é chamado',
    '- Então: retorna zero',
    '',
  ].join('\n');
}

function runJsonEvent(repo, args, env) {
  const result = runAegisCli(repo, args, env);
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    payload = null;
  }
  const events = parseGateEvents(result.stderr);
  return { result, payload, events };
}

test('AC-1: verify-contract falho emite evento estruturado sem poluir stdout JSON', () => {
  const repo = createGateRepo('aegis-gate-event-ac1-');
  try {
    const env = humanEnvFor(repo);
    const missing = runJsonEvent(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(missing.result.status, 1);
    assert.equal(missing.payload?.ok, false);
    assert.equal(missing.events.length, 1);
    const event = missing.events[0];
    assert.equal(event.schema, GATE_EVENT_SCHEMA);
    assert.equal(event.command, 'verify-contract');
    assert.equal(event.gate, 'contract');
    assert.equal(event.ok, false);
    assert.equal(event.code, missing.payload.code);
    assert.equal(event.fixHint, missing.payload.fixHint);
    assert.ok(missing.result.stderr.includes(GATE_EVENT_PREFIX));

    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), '# Contrato\n## Escopo\n- incompleto\n');
    const invalid = runJsonEvent(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(invalid.result.status, 1);
    assert.ok(invalid.payload?.ok === false);
    assert.equal(invalid.events.length, 1);
    assert.equal(invalid.events[0].code, invalid.payload.code);
    assert.equal(invalid.events[0].fixHint, invalid.payload.fixHint);

    const text = runAegisCli(repo, ['verify-contract', '--dry-run'], env);
    assert.equal(text.status, 1);
    assert.ok(text.stderr.includes('[AEGIS][CONTRACT] FAIL'));
    assert.equal(parseGateEvents(text.stderr).length, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2: gates simples e check emitem eventos com código acionável', () => {
  const repo = createGateRepo('aegis-gate-event-ac2-');
  const checkRepo = createGateRepo('aegis-gate-event-ac2-check-');
  try {
    const env = humanEnvFor(repo);
    const guard = runJsonEvent(repo, ['guard-path', 'src/a.mjs', '--json'], env);
    assert.equal(guard.result.status, 1);
    assert.equal(guard.payload?.allowed, false);
    assert.equal(guard.events.length, 1);
    assert.equal(guard.events[0].command, 'guard-path');
    assert.equal(guard.events[0].gate, 'guard');
    assert.equal(guard.events[0].code, guard.payload.code);
    assert.equal(guard.events[0].fixHint, guard.payload.fixHint);

    const staged = runJsonEvent(repo, ['verify-staged', '--json'], env);
    assert.equal(staged.result.status, 1);
    assert.equal(staged.events.length, 1);
    assert.equal(staged.events[0].command, 'verify-staged');
    assert.equal(staged.events[0].gate, 'staged');
    assert.equal(staged.events[0].code, staged.payload.code);
    assert.equal(staged.events[0].fixHint, staged.payload.fixHint);

    const review = runJsonEvent(repo, ['record-review', 'PASS', '--json'], env);
    assert.equal(review.result.status, 1);
    assert.equal(review.events.length, 1);
    assert.equal(review.events[0].command, 'record-review');
    assert.equal(review.events[0].gate, 'review');
    assert.equal(review.events[0].code, 'CONTRACT_REVIEW_REQUIRED');

    writeFileSync(resolve(checkRepo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
    writeFileSync(resolve(checkRepo, '.harness/runtime/contract.md'), validContractLines());
    writeFileSync(resolve(checkRepo, 'src/a.mjs'), 'export const a = 2;\n');
    const check = runJsonEvent(checkRepo, ['check', '--json'], humanEnvFor(checkRepo));
    assert.equal(check.result.status, 1);
    assert.equal(check.payload?.ok, false);
    assert.equal(check.events.length, 1);
    assert.equal(check.events[0].command, 'check');
    assert.equal(check.events[0].gate, 'check');
    const failedSteps = check.payload.results.filter((step) => !step.ok);
    assert.ok(failedSteps.length > 0);
    assert.equal(check.events[0].code, failedSteps[0].code);
    assert.equal(check.events[0].fixHint, failedSteps[0].fixHint);
    assert.deepEqual(check.events[0].codes, failedSteps.map((step) => step.code));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(checkRepo, { recursive: true, force: true });
  }
});

test('AC-3: caminhos de sucesso não emitem evento e o parser é estrito', () => {
  const repo = createGateRepo('aegis-gate-event-ac3-');
  try {
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), validContractLines());
    const env = humanEnvFor(repo);
    const ok = runJsonEvent(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(ok.result.status, 0, ok.result.stderr);
    assert.equal(ok.payload?.ok, true);
    assert.equal(ok.events.length, 0);
    assert.equal(ok.result.stderr.includes(GATE_EVENT_PREFIX), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  const valid = buildGateFailureEvent({
    command: 'check',
    gate: 'check',
    code: 'SCOPE_VIOLATION',
    fixHint: 'Corrija o escopo.',
    codes: ['SCOPE_VIOLATION', 'TESTS_FAILED'],
  });
  const formatted = formatGateEvent(valid);
  assert.ok(formatted.startsWith(`${GATE_EVENT_PREFIX}{"schema":"${GATE_EVENT_SCHEMA}"`));
  assert.deepEqual(parseGateEvents(formatted), [valid]);
  const noisy = [
    formatted.trimEnd(),
    `${GATE_EVENT_PREFIX}{bad json`,
    `${GATE_EVENT_PREFIX}${JSON.stringify({ ...valid, schema: 'outro' })}`,
    `${GATE_EVENT_PREFIX}${JSON.stringify({ ...valid, ok: true })}`,
    `${GATE_EVENT_PREFIX}${JSON.stringify({ ...valid, gate: '' })}`,
    `${GATE_EVENT_PREFIX}${JSON.stringify({ ...valid, fixHint: 3 })}`,
    `${GATE_EVENT_PREFIX}${JSON.stringify({ ...valid, codes: [1] })}`,
    'linha comum sem evento',
  ].join('\n');
  assert.deepEqual(parseGateEvents(noisy), [valid]);
  assert.deepEqual(parseGateEvents(''), []);
  assert.deepEqual(parseGateEvents(null), []);
});
