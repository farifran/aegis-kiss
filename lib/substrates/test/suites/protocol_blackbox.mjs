import assert from 'node:assert/strict';
import test from 'node:test';

// Fase 0 do plano caixa-preta (escopo A): o modelo pode ler código do
// produto; não deve precisar ler código/docs/help do Aegis para operar.
// Este oráculo congela as tarefas de conformidade e o instrumento que
// classifica leituras. A Fase 1 adiciona o driver cego sobre observe/act.

export const BLACKBOX_ORACLE = Object.freeze([
  { id: 'normal', phase: 1, expect: 'submit_decision -> human_seal -> close -> done' },
  { id: 'injected-field-error', phase: 1, expect: 'erro INPUT com field e correção em 1 retry' },
  { id: 'high-risk-review', phase: 2, expect: 'attest_review sem placeholder' },
  { id: 'md-only-markdown', phase: 2, expect: 'CONTRACT_MD_ONLY com submit_decision como única ação' },
  { id: 'seal-pending', phase: 1, expect: 'actor=human, modelo não age' },
  { id: 'check-failing', phase: 2, expect: 'erro CHECK com arquivo/linha e fix' },
  { id: 'stale-revision', phase: 1, expect: 'STATE_STALE com envelope novo' },
]);

// Teto de bytes de protocolo do fluxo feliz caixa-preta (observe+act+close).
const PROTOCOL_BYTE_BUDGET = 7563;

test('Caixa-preta Fase 0 AC-1: oráculo congelado', () => {
  assert.deepEqual(BLACKBOX_ORACLE.map((task) => task.id), [
    'normal', 'injected-field-error', 'high-risk-review', 'md-only-markdown',
    'seal-pending', 'check-failing', 'stale-revision',
  ]);
});

test('Caixa-preta Fase 0 AC-2: classificador separa sistema, runtime e produto', () => {
  const counts = countSystemReads([
    'src/calc.ts', 'src/calc.test.ts',
    '.harness/runtime/brief.md', '.harness/runtime/decision.json',
    'lib/lib/flow_control.mjs', 'README.md',
    'node_modules/@farifran/aegis/lib/lib/trust_state.mjs',
    '.opencode/plugin.mjs', 'docs/contrato-risco-alto.md',
  ]);
  assert.deepEqual(counts, { system: 5, runtime: 2, product: 2 });
  assert.equal(classifyModelRead('./src/index.ts'), 'product');
  assert.equal(countSystemReads(['src/a.ts', '.harness/runtime/contract.json']).system, 0);
});

// --- Fase 1: driver cego -------------------------------------------------
// O driver só enxerga o envelope observe/act e o código do produto.
// Toda leitura dele passa pelo trace classificado da Fase 0.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { checkFailureErrors } from '../../../lib/flow_control.mjs';
import { classifyModelRead, countSystemReads, humanEnvFor, initGitRepo, rootDir, sealContractInTest, validCalcContractText } from '../_helpers.mjs';

class BlindDriver {
  constructor(repo) {
    this.repo = repo;
    this.trace = [];
    this.protocolBytes = 0;
    this.commands = 0;
  }

  #cli(args, input = null) {
    this.commands += 1;
    const result = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), ...args], {
      cwd: this.repo, env: humanEnvFor(this.repo), encoding: 'utf8', input,
    });
    this.protocolBytes += Buffer.byteLength(result.stdout ?? '', 'utf8');
    return { status: result.status, envelope: JSON.parse(result.stdout), stderr: result.stderr };
  }

  observe() {
    const { status, envelope } = this.#cli(['observe']);
    assert.equal(status, 0);
    return envelope;
  }

  act(envelope, payload = {}) {
    const request = JSON.stringify({ action: envelope.action.id, revision: envelope.revision, payload });
    this.protocolBytes += Buffer.byteLength(request, 'utf8');
    return this.#cli(['act'], request);
  }

  actChain(envelope, payload, then) {
    const request = JSON.stringify({ action: envelope.action.id, revision: envelope.revision, payload, then });
    this.protocolBytes += Buffer.byteLength(request, 'utf8');
    return this.#cli(['act'], request);
  }

  readProduct(relPath) {
    this.trace.push(relPath);
    return readFileSync(resolve(this.repo, relPath), 'utf8');
  }

  writeProduct(relPath, content) {
    writeFileSync(resolve(this.repo, relPath), content);
  }

  get systemReads() {
    return countSystemReads(this.trace).system;
  }
}

function decisionPayload(authorizedFiles) {
  return {
    scope: ['Ajustar add em src/calc.mjs para somar números.'],
    authorizedFiles,
    scenarios: [
      ['main', 'soma', 'dois inteiros', 'add é chamado', 'retorna a soma'],
      ['boundary', 'zero', 'inteiro e zero', 'add é chamado', 'retorna o inteiro'],
    ],
  };
}

function setupBriefReadyRepo(prefix, { brief = true, reviewer = null } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, 'src'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'], ...(reviewer ? { independentReviewerId: reviewer } : {}) }, null, 2)}\n`);
  writeFileSync(resolve(repo, 'src/calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  writeFileSync(resolve(repo, 'src/calc.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './calc.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\ntest('AC-2: zero', () => { assert.equal(add(4, 0), 4); });\n");
  initGitRepo(repo);
  if (brief) writeFileSync(resolve(repo, '.harness/runtime/brief.md'), '# brief\n');
  return repo;
}

test('Caixa-preta Fase 1 AC-1: driver cego completa tarefa normal com systemReads=0', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-happy-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    assert.equal(observed.protocol, 'aegis.protocol.v2');
    assert.equal(observed.state, 'BRIEF_READY');
    assert.equal(observed.actor, 'model');
    assert.equal(observed.action.id, 'submit_decision');
    assert.equal(observed.action.inputSchema.properties.accept, undefined, 'accept não é projetado');
    assert.equal(observed.action.inputSchema.properties.patch, undefined, 'patch não é projetado');
    assert.ok(observed.action.template.scenarios.length >= 2);
    assert.equal('command' in observed.action, false, 'envelope não pode exigir montar comando');
    assert.equal(JSON.stringify(observed).includes('rules'), false, 'sem rules em prosa');

    const submitted = driver.act(observed, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(submitted.envelope.state, 'SEAL_REQUIRED');
    assert.equal(submitted.envelope.actor, 'human');
    assert.equal(submitted.envelope.action.id, 'human_seal');
    assert.equal(submitted.envelope.result.code, 'CONTRACT_APPLIED');

    // Selo é do humano (harness), não do modelo.
    const sealed = await sealContractInTest(repo, { env: humanEnvFor(repo) });
    assert.equal(sealed.status, 0, sealed.stderr);

    const implementing = driver.observe();
    assert.equal(implementing.state, 'IMPLEMENTING');
    assert.equal(implementing.action.id, 'close');
    assert.equal(submitted.envelope.action.context.afterSeal.action, 'close');
    assert.equal(submitted.envelope.action.context.afterSeal.revision, implementing.revision,
      'revision pós-selo entregue no human_seal dispensa observe/STATE_STALE');
    const product = driver.readProduct('src/calc.mjs');
    driver.writeProduct('src/calc.mjs', product.replace('a + b', 'Number(a) + Number(b)'));
    const productTest = driver.readProduct('src/calc.test.mjs');
    driver.writeProduct('src/calc.test.mjs', `${productTest}test('AC-2: zero reforçado', () => { assert.equal(add(0, 0), 0); });\n`);
    const closed = driver.act(implementing, {});
    assert.equal(closed.status, 0, JSON.stringify(closed.envelope) + closed.stderr);
    assert.equal(closed.envelope.result.code, 'CLOSE_PASS');
    assert.equal(closed.envelope.state, 'READY_TO_COMMIT');
    assert.equal(closed.envelope.actor, 'done');
    assert.equal(closed.envelope.action, null);
    const terminal = driver.observe();
    assert.equal(terminal.state, 'READY_TO_COMMIT');
    assert.equal(terminal.actor, 'done', 'observe pós-CLOSE_PASS projeta done, não close');
    assert.equal(terminal.action, null);
    assert.equal(driver.systemReads, 0);
    assert.ok(driver.protocolBytes <= PROTOCOL_BYTE_BUDGET,
      `bytes de protocolo ${driver.protocolBytes} acima do gate ${PROTOCOL_BYTE_BUDGET}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta close prematuro: instrução ordena implementar antes e diagnóstico projeta a causa', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-premature-close-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    assert.match(observed.action.context.instruction, /literal de erro\/valor e ordem de validação da demanda/u);
    const submitted = driver.act(observed, decisionPayload(['src/novo.mjs:novo', 'src/novo.test.mjs:novo']));
    assert.equal(submitted.envelope.action.id, 'human_seal');
    assert.match(submitted.envelope.action.context.instruction, /sem observe: implemente/u);
    const sealed = await sealContractInTest(repo, { env: humanEnvFor(repo) });
    assert.equal(sealed.status, 0, sealed.stderr);
    const implementing = driver.observe();
    assert.equal(implementing.action.id, 'close');
    assert.match(implementing.action.context.instruction, /Implemente antes de close/u);
    assert.match(implementing.action.context.instruction, /:novo = criar, sem ler/u);
    const premature = driver.act(implementing, {});
    assert.equal(premature.envelope.errors[0].code, 'CLOSE_STAGE_FAILED');
    assert.match(premature.envelope.errors[0].summary, /git add dos autorizados falhou/u);
    assert.match(premature.envelope.errors[0].fixHint, /Implemente os arquivos autorizados antes de close/u);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta close: só produto autorizado + teste companheiro novo fecha em 1 close', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-companion-close-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    const submitted = driver.act(observed, decisionPayload(['src/novo.mjs:novo']));
    assert.equal(submitted.envelope.action.id, 'human_seal', submitted.stderr);
    const sealed = await sealContractInTest(repo, { env: humanEnvFor(repo) });
    assert.equal(sealed.status, 0, sealed.stderr);
    const implementing = driver.observe();
    driver.writeProduct('src/novo.mjs', 'export function add(a, b) {\n  return a + b;\n}\n');
    driver.writeProduct('src/novo.test.mjs', "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './novo.mjs';\ntest('AC-1: soma', () => { assert.equal(add(2, 3), 5); });\ntest('AC-2: zero', () => { assert.equal(add(4, 0), 4); });\n");
    const closed = driver.act(implementing, {});
    assert.equal(closed.status, 0, JSON.stringify(closed.envelope) + closed.stderr);
    assert.equal(closed.envelope.result.code, 'CLOSE_PASS');
    assert.equal(closed.envelope.actor, 'done');
    // Close repetido com revision velha sobre terminal: CLOSE_PASS, sem STATE_STALE.
    const repeated = driver.act({ action: { id: 'close' }, revision: 'velha' }, {});
    assert.equal(repeated.envelope.result.code, 'CLOSE_PASS', JSON.stringify(repeated.envelope));
    assert.deepEqual(repeated.envelope.errors, []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta Fase 1 AC-2: erro injetado corrige em 1 retry só pelo ponteiro', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-error-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    const invalid = driver.act(observed, decisionPayload(['README.md', 'src/calc.test.mjs']));
    assert.equal(invalid.status, 1);
    const [error] = invalid.envelope.errors;
    assert.equal(error.category, 'INPUT');
    assert.equal(error.field, '/authorizedFiles/0');
    assert.equal(error.retryable, true);
    assert.deepEqual(error.fix, { action: 'submit_decision', field: '/authorizedFiles/0' });

    const corrected = driver.act(invalid.envelope, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(corrected.status, 0, corrected.stderr);
    assert.equal(corrected.envelope.state, 'SEAL_REQUIRED');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta Fase 1 AC-3: revisão velha e ação ilegal falham fechado com envelope novo', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-stale-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    const stale = driver.act({ ...observed, revision: 'velha' }, decisionPayload(['src/calc.mjs']));
    assert.equal(stale.status, 1);
    assert.equal(stale.envelope.errors[0].code, 'STATE_STALE');
    assert.equal(stale.envelope.errors[0].category, 'STATE');
    assert.equal(stale.envelope.revision, observed.revision);

    const illegal = driver.act({ ...observed, action: { id: 'close' } }, {});
    assert.equal(illegal.status, 1);
    assert.equal(illegal.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
    assert.equal(illegal.envelope.errors[0].fix.action, 'submit_decision');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});


// --- Fase 2: protocolo completo -------------------------------------------
const reviewDigest = createHash('sha256').update('revisao-independente').digest('hex');

test('Caixa-preta Fase 2 AC-1: start entrega brief como evidência e selo é do humano', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-start-', { brief: false });
  try {
    const driver = new BlindDriver(repo);
    const idle = driver.observe();
    assert.equal(idle.state, 'IDLE');
    assert.equal(idle.action.id, 'start');
    assert.deepEqual(idle.action.inputSchema.required, ['demand']);
    const started = driver.act(idle, { demand: 'ajustar add em src/calc.mjs' });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.envelope.state, 'BRIEF_READY');
    assert.equal(started.envelope.action.id, 'submit_decision');
    assert.ok(started.envelope.evidence.brief.excerptedPaths.includes('src/calc.mjs'));
    const submitted = driver.act(started.envelope, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(submitted.envelope.action.id, 'human_seal');
    assert.equal(submitted.envelope.actor, 'human');
    assert.equal(submitted.envelope.action.context.contractSemanticDigest, undefined, 'digest subtraído do human_seal');
    const sealAttempt = driver.act(submitted.envelope, {});
    assert.equal(sealAttempt.status, 1);
    assert.equal(sealAttempt.envelope.errors[0].code, 'SEAL_HUMAN_REQUIRED');
    assert.equal(sealAttempt.envelope.errors[0].category, 'SEAL');
    assert.equal(sealAttempt.envelope.errors[0].retryable, false);
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta Fase 2 AC-2: alto risco attest_review e attest_diff_review sem placeholder', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-high-', { reviewer: 'reviewer-1' });
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    const submitted = driver.act(observed, { ...decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']), risk: 'high' });
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(submitted.envelope.state, 'REVIEW_REQUIRED');
    assert.equal(submitted.envelope.actor, 'reviewer');
    assert.equal(submitted.envelope.action.id, 'attest_review');
    assert.equal(submitted.envelope.action.context.stage, 'S4.1');
    assert.equal(submitted.envelope.action.context.requiredReviewerId, 'reviewer-1');
    assert.ok(submitted.envelope.action.context.contractSemanticDigest);
    assert.equal(JSON.stringify(submitted.envelope).includes('<'), false, 'zero placeholder');

    const stale = driver.act({ ...submitted.envelope, revision: 'velha' }, { verdict: 'PASS' });
    assert.equal(stale.envelope.errors[0].code, 'STATE_STALE');

    const attested = driver.act(submitted.envelope, { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest });
    assert.equal(attested.status, 0, JSON.stringify(attested.envelope) + attested.stderr);
    assert.equal(attested.envelope.state, 'SEAL_REQUIRED');

    const sealed = await sealContractInTest(repo, { env: humanEnvFor(repo) });
    assert.equal(sealed.status, 0, sealed.stderr);
    const implementing = driver.observe();
    driver.writeProduct('src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    driver.writeProduct('src/calc.test.mjs', `${driver.readProduct('src/calc.test.mjs')}test('AC-2: zero alto risco', () => { assert.equal(add(0, 0), 0); });\n`);
    const closeAttempt = driver.act(implementing, {});
    assert.equal(closeAttempt.envelope.state, 'DIFF_REVIEW_REQUIRED');
    assert.equal(closeAttempt.envelope.action.id, 'attest_diff_review');
    assert.equal(closeAttempt.envelope.action.context.stage, 'S4.2');
    assert.ok(closeAttempt.envelope.action.context.treeSha);
    const diffAttested = driver.act(closeAttempt.envelope, { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest });
    assert.equal(diffAttested.status, 0, JSON.stringify(diffAttested.envelope) + diffAttested.stderr);
    // Stage+check já passaram no closeAttempt: atestar S4.2 projeta terminal
    // done direto, sem segundo close.
    assert.equal(diffAttested.envelope.state, 'READY_TO_COMMIT');
    assert.equal(diffAttested.envelope.actor, 'done');
    assert.equal(diffAttested.envelope.action, null);
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta Fase 2 AC-3: contract.md órfão projeta submit_decision como única ação', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-md-only-');
  try {
    writeFileSync(resolve(repo, '.harness/runtime/contract.md'), validCalcContractText());
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    assert.equal(observed.action.id, 'submit_decision');
    assert.equal(observed.actor, 'model');
    assert.equal(observed.errors[0].code, 'CONTRACT_MD_ONLY');
    assert.equal(observed.errors[0].fix.action, 'submit_decision');
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract.json')), false);
    const submitted = driver.act(observed, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(submitted.status, 0, JSON.stringify(submitted.envelope) + submitted.stderr);
    assert.equal(submitted.envelope.result.code, 'CONTRACT_APPLIED');
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract.json')), true);
    assert.equal(submitted.envelope.state, 'SEAL_REQUIRED');
    assert.equal(submitted.envelope.action.id, 'human_seal');
    assert.equal(submitted.envelope.actor, 'human');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta Fase 2 AC-4: check falhando volta CHECK com arquivo/linha e fix close', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-check-');
  try {
    const driver = new BlindDriver(repo);
    driver.act(driver.observe(), decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal((await sealContractInTest(repo, { env: humanEnvFor(repo) })).status, 0);
    const implementing = driver.observe();
    driver.writeProduct('src/calc.mjs', 'export function add(a, b) {\n  return a - b;\n}\n');
    driver.writeProduct('src/calc.test.mjs', `${driver.readProduct('src/calc.test.mjs')}test('AC-2: zero check', () => { assert.equal(add(0, 0), 0); });\n`);
    const failed = driver.act(implementing, {});
    assert.equal(failed.status, 1);
    const checkError = failed.envelope.errors.find((error) => error.category === 'CHECK');
    assert.ok(checkError, JSON.stringify(failed.envelope.errors));
    assert.match(checkError.field, /^src\/calc\.test\.mjs:\d+$/u);
    assert.equal(checkError.fix.action, 'close');
    // Diagnóstico projetado: sem summary/fixHint/details o modelo adivinha
    // e repete close (loop do smoke ao vivo); fix manda editar antes.
    assert.equal(checkError.fix.kind, 'edit_then_retry');
    assert.equal(typeof checkError.summary, 'string');
    assert.ok(checkError.summary.length > 0 && checkError.summary.length <= 240);
    assert.equal(typeof checkError.fixHint, 'string');
    assert.ok(checkError.fixHint.length > 0 && checkError.fixHint.length <= 360);
    assert.ok(Array.isArray(checkError.details) && checkError.details.length >= 1);
    assert.ok(checkError.details.length <= 5, 'details limitados a 5 linhas');
    assert.ok(checkError.details.every((line) => line.length <= 300));
    driver.writeProduct('src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    const closed = driver.act(failed.envelope, {});
    assert.equal(closed.status, 0, JSON.stringify(closed.envelope) + closed.stderr);
    assert.equal(closed.envelope.actor, 'done');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta alto risco sem reviewer: estado humano, sem deadlock nem auto-configuração', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-high-noreviewer-');
  try {
    const driver = new BlindDriver(repo);
    const submitted = driver.act(driver.observe(), { ...decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']), risk: 'high' });
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(submitted.envelope.state, 'REVIEW_REQUIRED');
    assert.equal(submitted.envelope.actor, 'human');
    assert.equal(submitted.envelope.action.id, 'configure_reviewer');
    assert.deepEqual(submitted.envelope.action.allowedWrites, []);
    assert.equal(submitted.envelope.action.context.requiredReviewerId, null);
    assert.equal(submitted.envelope.action.context.configKey, 'independentReviewerId');
    assert.deepEqual(submitted.envelope.errors, [], 'estado humano não marca submit como falha');
    assert.match(submitted.envelope.action.context.summary, /reviewer independente/u);
    assert.match(submitted.envelope.action.context.fixHint, /independentReviewerId/u);

    // Modelo tentando executar a ação humana: recusado, sem configurar nada.
    const attempt = driver.act(submitted.envelope, { reviewer: 'eu-mesmo' });
    assert.equal(attempt.status, 1);
    assert.equal(attempt.envelope.errors[0].code, 'REVIEWER_CONFIG_HUMAN_REQUIRED');
    assert.equal(attempt.envelope.errors[0].retryable, false);
    assert.match(attempt.envelope.errors[0].summary, /decisão humana/u);
    assert.equal(driver.observe().action.id, 'configure_reviewer', 'tentativa do modelo não configurou reviewer');

    // Humano configura; observe projeta attest com schema honesto de risco alto.
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'], independentReviewerId: 'reviewer-1' }, null, 2)}\n`);
    const attest = driver.observe();
    assert.equal(attest.actor, 'reviewer');
    assert.equal(attest.action.id, 'attest_review');
    assert.deepEqual(attest.action.inputSchema.required, ['verdict', 'reviewer', 'reviewDigest']);
    const missingDigest = driver.act(attest, { verdict: 'PASS', reviewer: 'reviewer-1' });
    assert.equal(missingDigest.envelope.errors[0].field, '/payload/reviewDigest');
    const wrongReviewer = driver.act(attest, { verdict: 'PASS', reviewer: 'outro', reviewDigest });
    assert.equal(wrongReviewer.status, 1);
    assert.equal(wrongReviewer.envelope.errors[0].category, 'REVIEW');
    assert.match(wrongReviewer.envelope.errors[0].summary, /reviewer configurado \(reviewer-1\)/u);
    assert.match(wrongReviewer.envelope.errors[0].fixHint, /reviewer configurado/u);
    const attested = driver.act(attest, { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest });
    assert.equal(attested.status, 0, JSON.stringify(attested.envelope) + attested.stderr);
    assert.equal(attested.envelope.state, 'SEAL_REQUIRED');
    // Config do reviewer (humano, fora do escopo de produto) não pode virar
    // SCOPE_VIOLATION no close: reverter a config faria o S4.2 perder o reviewer.
    assert.equal((await sealContractInTest(repo, { env: humanEnvFor(repo) })).status, 0);
    const implementing = driver.observe();
    driver.writeProduct('src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    driver.writeProduct('src/calc.test.mjs', `${driver.readProduct('src/calc.test.mjs')}test('AC-2: zero sem reviewer inicial', () => { assert.equal(add(0, 0), 0); });\n`);
    const closeAttempt = driver.act(implementing, {});
    assert.equal(closeAttempt.envelope.state, 'DIFF_REVIEW_REQUIRED', JSON.stringify(closeAttempt.envelope));
    assert.equal(closeAttempt.envelope.action.id, 'attest_diff_review');
    assert.equal(closeAttempt.envelope.action.context.requiredReviewerId, 'reviewer-1');
    const diffAttested = driver.act(closeAttempt.envelope, { verdict: 'PASS', reviewer: 'reviewer-1', reviewDigest });
    assert.equal(diffAttested.status, 0, JSON.stringify(diffAttested.envelope) + diffAttested.stderr);
    assert.equal(diffAttested.envelope.actor, 'done');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta ação composta: start+submit_decision numa chamada, para no selo humano', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-chain-', { brief: false });
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    assert.equal(observed.action.id, 'start');
    assert.match(observed.action.context.chain, /submit_decision/u);
    assert.match(observed.action.context.instruction, /antes do selo/u);
    const chained = driver.actChain(observed, { demand: 'Ajustar add em src/calc.mjs' }, [
      { action: 'submit_decision', payload: decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']) },
      { action: 'close', payload: {} },
    ]);
    assert.equal(chained.status, 0, JSON.stringify(chained.envelope) + chained.stderr);
    assert.equal(chained.envelope.state, 'SEAL_REQUIRED');
    assert.equal(chained.envelope.actor, 'human');
    assert.deepEqual(chained.envelope.result.steps.map((step) => step.action), ['start', 'submit_decision']);
    assert.deepEqual(chained.envelope.result.chainStopped, { requested: 'close', legal: 'human_seal', reason: 'human' });
    assert.ok(chained.envelope.evidence.brief, 'evidence do start preservada na cadeia');
    assert.match(chained.envelope.action.context.instruction, /Pare: selo é humano/u);
    assert.ok(chained.envelope.action.context.expectedTestNames.length >= 2);
    assert.match(chained.envelope.action.context.expectedTestNames[0], /^AC-1 /u);
    assert.equal(driver.commands, 2, 'observe + 1 act composto');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta ação composta: passo ilegal para sem desfazer o passo válido', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-chain-illegal-');
  try {
    const driver = new BlindDriver(repo);
    const chained = driver.actChain(driver.observe(), decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']), [
      { action: 'attest_review', payload: { verdict: 'PASS' } },
    ]);
    assert.equal(chained.status, 0, JSON.stringify(chained.envelope) + chained.stderr);
    assert.equal(chained.envelope.action.id, 'human_seal');
    assert.equal(chained.envelope.result.chainStopped.reason, 'human');
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta ask_user bounded: pergunta, humano responde, proveniência sela em decisions', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-ask-');
  try {
    const driver = new BlindDriver(repo);
    const observed = driver.observe();
    assert.equal(observed.action.id, 'submit_decision');
    assert.deepEqual(observed.action.alternatives.map((a) => a.id), ['ask_user']);
    assert.match(observed.action.alternatives[0].context.guard, /Demanda clara vence repo/u);
    assert.equal(observed.action.alternatives[0].template.trigger, 'material_gap|high_risk|irreversible');
    assert.match(observed.action.alternatives[0].template.questions[0].evidence, /UNKNOWN:/u);
    assert.deepEqual(
      Object.keys(observed.action.alternatives[0].template.questions[0]).sort(),
      ['assumption', 'challenge', 'consequence', 'default', 'evidence', 'options', 'recommended', 'recommendedReason'],
    );
    assert.ok(Array.isArray(observed.action.alternatives[0].template.questions[0].options));
    assert.ok(observed.action.alternatives[0].template.questions[0].options.length >= 2);
    assert.equal(Number.isInteger(observed.action.alternatives[0].template.questions[0].recommended), true);
    assert.equal(typeof observed.action.alternatives[0].template.questions[0].default, 'string');
    assert.equal(observed.action.alternatives[0].inputSchema, undefined, 'alternativa projeta template, não schema cheio');
    const question = {
      assumption: 'Arredondar para cima', challenge: 'Truncar preserva total',
      consequence: 'Muda escopo e resultado', evidence: 'A demanda não define a regra de arredondamento',
      options: ['Arredondar', 'Truncar'], recommended: 1,
      recommendedReason: 'Preserva total', default: 'Truncar',
    };
    // Anti-preguiça: evidência sem lacuna é rejeitada por campo.
    const ask = (env, payload) => driver.actChain({ ...env, action: { id: 'ask_user' } }, payload, []);
    const bad = ask(observed, { trigger: 'material_gap', questions: [{ ...question, evidence: 'preguiça' }] });
    assert.equal(bad.envelope.errors[0].field, '/payload/questions/0/evidence');
    const asked = ask(driver.observe(), { trigger: 'material_gap', questions: [question] });
    assert.equal(asked.status, 0, JSON.stringify(asked.envelope));
    assert.equal(asked.envelope.actor, 'human');
    assert.equal(asked.envelope.action.id, 'answer_questions');
    const answered = driver.act(asked.envelope, { answers: [null] });
    assert.equal(answered.status, 0, JSON.stringify(answered.envelope));
    assert.equal(answered.envelope.action.id, 'submit_decision');
    assert.equal(answered.envelope.action.alternatives, undefined, '1 rodada só');
    const submitted = driver.act(answered.envelope, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(submitted.status, 0, JSON.stringify(submitted.envelope));
    const contract = JSON.parse(readFileSync(resolve(repo, '.harness/runtime/contract.json'), 'utf8'));
    assert.ok(JSON.stringify(contract).includes('default registrado (sem escolha humana): Arredondar para cima -> Truncar'));
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('Caixa-preta sem agente de perguntas: declare_gap e formulate_questions falham fechado e gaps.json é ignorado', () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-no-qagent-');
  try {
    const driver = new BlindDriver(repo);
    const gapsPath = resolve(repo, '.harness/runtime/gaps.json');
    writeFileSync(gapsPath, `${JSON.stringify({
      trigger: 'material_gap',
      gaps: [{ assumption: 'A', default: 'B', evidence: 'UNKNOWN: x', consequence: 'C' }],
    })}\n`);
    const observed = driver.observe();
    const rawObserved = JSON.stringify(observed);
    assert.equal(observed.action.id, 'submit_decision');
    assert.equal(observed.actor, 'model');
    assert.deepEqual(observed.action.alternatives.map((a) => a.id), ['ask_user']);
    assert.equal(rawObserved.includes('declare_gap'), false);
    assert.equal(rawObserved.includes('formulate_questions'), false);
    assert.equal(rawObserved.includes('question_agent'), false);
    const gapAttempt = driver.actChain({ ...observed, action: { id: 'declare_gap' } },
      { trigger: 'material_gap', gaps: [{ assumption: 'A', default: 'B', evidence: 'UNKNOWN: x', consequence: 'C' }] }, []);
    assert.equal(gapAttempt.status, 1);
    assert.equal(gapAttempt.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
    assert.equal(gapAttempt.envelope.action.id, 'submit_decision');
    assert.equal(gapAttempt.envelope.actor, 'model');
    const formAttempt = driver.actChain({ ...driver.observe(), action: { id: 'formulate_questions' } },
      { source: 'fallback', fallbackReason: 'x', questions: [] }, []);
    assert.equal(formAttempt.status, 1);
    assert.equal(formAttempt.envelope.errors[0].code, 'STATE_ACTION_ILLEGAL');
    assert.equal(formAttempt.envelope.action.id, 'submit_decision');
    assert.equal(formAttempt.envelope.actor, 'model');
    assert.equal(formAttempt.envelope.errors[0].fix.action, 'submit_decision');
    assert.equal(existsSync(gapsPath), true);
    assert.equal(driver.systemReads, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});


// --- Sem decisão pré-preenchida (subtração KISS Lote 3) ---
test('Sem pré-preenchida: start confiante projeta submit_decision padrão com template e sem prefilled.json', () => {
  const repo = setupBriefReadyRepo('aegis-no-prefill-start-', { brief: false });
  try {
    const driver = new BlindDriver(repo);
    const started = driver.act(driver.observe(), { demand: 'ajustar add em src/calc.mjs para somar números' });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.envelope.action.id, 'submit_decision');
    assert.equal(started.envelope.action.context.prefilled, undefined);
    assert.equal(started.envelope.evidence.prefilled, undefined);
    assert.ok(started.envelope.action.template.scenarios.length >= 2);
    assert.equal(started.envelope.action.inputSchema.properties.patch, undefined);
    assert.equal(started.envelope.action.inputSchema.properties.accept, undefined);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/prefilled.json')), false);
    assert.equal(driver.systemReads, 0);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('Sem pré-preenchida: patch e accept falham fechado e reparo reapresenta demanda verbatim', () => {
  const repo = setupBriefReadyRepo('aegis-no-prefill-reject-', { brief: false });
  try {
    const driver = new BlindDriver(repo);
    const demand = 'ajustar add em src/calc.mjs para somar números';
    const started = driver.act(driver.observe(), { demand });
    const withPatch = driver.act(started.envelope, { patch: { scenarios: decisionPayload([]).scenarios } });
    assert.equal(withPatch.status, 1);
    assert.equal(withPatch.envelope.errors[0].code, 'INPUT_FIELD_INVALID');
    assert.equal(withPatch.envelope.errors[0].field, '/payload/patch');
    const withAccept = driver.act(driver.observe(), { accept: true });
    assert.equal(withAccept.status, 1);
    assert.equal(withAccept.envelope.errors[0].code, 'INPUT_FIELD_INVALID');
    assert.equal(withAccept.envelope.errors[0].field, '/payload/accept');
    const incomplete = driver.act(driver.observe(), { scope: ['Só escopo'] });
    assert.equal(incomplete.status, 1);
    assert.equal(incomplete.envelope.errors[0].code, 'INPUT_FIELD_INVALID');
    assert.equal(incomplete.envelope.errors[0].field, '/payload/authorizedFiles');
    assert.equal(incomplete.envelope.action.context.demand, demand);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('Sem pré-preenchida: decisão completa após start fecha para human_seal preservando demand verbatim', () => {
  const repo = setupBriefReadyRepo('aegis-no-prefill-submit-', { brief: false });
  try {
    const driver = new BlindDriver(repo);
    const demand = 'ajustar add em src/calc.mjs para somar números';
    const started = driver.act(driver.observe(), { demand });
    const submitted = driver.act(started.envelope, decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(submitted.status, 0, JSON.stringify(submitted.envelope));
    assert.equal(submitted.envelope.state, 'SEAL_REQUIRED');
    assert.equal(submitted.envelope.action.id, 'human_seal');
    assert.equal(submitted.envelope.action.context.demand, demand);
    assert.equal(submitted.envelope.result.code, 'CONTRACT_APPLIED');
    assert.equal(submitted.envelope.result.prefilled, undefined);
    assert.equal(existsSync(resolve(repo, '.harness/runtime/prefilled.json')), false);
    assert.equal(driver.systemReads, 0);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('S2 projeção de falhas: localizações tsc/:L/Python, descarte de node_modules/node: e truncamento causal', () => {
  const stepOutcome = (name, code, details) => checkFailureErrors({
    ok: false,
    check: { results: [{ name, ok: false, code, summary: 'falhou', fixHint: 'corrija', details }] },
  })[0];

  const tscErr = stepOutcome('typecheck', 'TYPECHECK_FAILED', [
    "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'",
  ]);
  assert.equal(tscErr.field, 'src/app.ts:12');
  assert.equal(tscErr.fix.field, 'src/app.ts:12');

  const pyRuleErr = stepOutcome('python_rules', 'PYTHON_RULES_FAILED', ['pkg/bad.py:L4: except nu']);
  assert.equal(pyRuleErr.field, 'pkg/bad.py:4');

  const pyTraceErr = stepOutcome('product_tests', 'TESTS_FAILED', ['File "pkg/bad.py", line 19, in f']);
  assert.equal(pyTraceErr.field, 'pkg/bad.py:19');

  const skipInternals = stepOutcome('product_tests', 'TESTS_FAILED', [
    'node:internal/test_runner/test:10',
    'node_modules/pkg/index.js:99',
    'src/real.mjs:7: failure',
  ]);
  assert.equal(skipInternals.field, 'src/real.mjs:7');

  const tailPriority = stepOutcome('product_tests', 'TESTS_FAILED', [
    '... (+30 linhas anteriores omitidas)',
    ...Array.from({ length: 12 }, (_, i) => `filler line ${i + 1}`),
    'AssertionError [ERR_ASSERTION]: 1 !== 2',
    'expected: 2',
    'actual: 1',
    'AC-2 ausente nos testes',
  ]);
  assert.equal(tailPriority.details.length, 5);
  assert.equal(tailPriority.details.some((l) => l.includes('linhas anteriores omitidas')), false);
  assert.ok(tailPriority.details.some((l) => l.includes('AssertionError')));
  assert.ok(tailPriority.details.some((l) => l.includes('AC-2 ausente nos testes')));
  assert.match(tailPriority.details[4], /^\.\.\. \(\+\d+ linha\(s\) omitida\(s\) de 17\)$/u);

  const tailPlain = stepOutcome('product_tests', 'TESTS_FAILED', [
    '... (+30 linhas anteriores omitidas)',
    ...Array.from({ length: 10 }, (_, i) => `plain output ${i + 1}`),
  ]);
  assert.equal(tailPlain.details.length, 5);
  assert.deepEqual(tailPlain.details.slice(0, 4), [
    'plain output 7', 'plain output 8', 'plain output 9', 'plain output 10',
  ]);
  assert.match(tailPlain.details[4], /^\.\.\. \(\+7 linha\(s\) omitida\(s\) de 11\)$/u);

  const short = stepOutcome('eslint', 'ESLINT_FAILED', ['line 1', 'line 2', 'line 3']);
  assert.deepEqual(short.details, ['line 1', 'line 2', 'line 3']);

  const empty = stepOutcome('eslint', 'ESLINT_FAILED', []);
  assert.equal(empty.details, undefined);
  assert.equal(empty.field, 'eslint');

  const nul = stepOutcome('typecheck', 'TYPECHECK_FAILED', null);
  assert.equal(nul.details, undefined);
  assert.equal(nul.field, 'typecheck');
});

test('S2 caixa-preta ponta-a-ponta: typecheckCommand tsc file(line,col) projeta field correto', async () => {
  const repo = setupBriefReadyRepo('aegis-blackbox-tsc-');
  try {
    writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({
      sourceRoots: ['src'],
      typecheckCommand: [process.execPath, '-e', "console.log(\"src/calc.ts(12,5): error TS2322: Type 'string' is not assignable\"); process.exit(1);"],
    }, null, 2)}\n`);
    initGitRepo(repo);
    const driver = new BlindDriver(repo);
    driver.act(driver.observe(), decisionPayload(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal((await sealContractInTest(repo, { env: humanEnvFor(repo) })).status, 0);
    const implementing = driver.observe();
    driver.writeProduct('src/calc.mjs', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    const failed = driver.act(implementing, {});
    assert.equal(failed.status, 1);
    const tcError = failed.envelope.errors.find((error) => error.code === 'TYPECHECK_FAILED');
    assert.ok(tcError, JSON.stringify(failed.envelope.errors));
    assert.equal(tcError.field, 'src/calc.ts:12');
    assert.equal(tcError.fix.field, 'src/calc.ts:12');
    assert.equal(tcError.fix.kind, 'edit_then_retry');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
