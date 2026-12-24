import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { evaluateGuardPath } from '../../../lib/path_guard.mjs';
import { computeContractSemanticDigest, contractSemantics, parseContractJson, renderContractMarkdown, toDecisionAuthoring } from '../../../lib/contract_json.mjs';
import {
  buildVerifyContractOutcome,
  authorizedPathsFromData,
  readSafeContract,
  validateContractStamp,
  verifyContract,
} from '../../../lib/contract_verifier.mjs';
import { deriveTrustState } from '../../../lib/trust_state.mjs';
import { CONTRACT_STAMP_SCHEMA } from '../../../lib/protocol_manifest.mjs';
import { humanEnvFor, initGitRepo, runAegisCli, sealContractInTest } from '../_helpers.mjs';

const corpus = JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/contract_corpus.json'), 'utf8'));
const caseById = new Map(corpus.cases.map((entry) => [entry.id, entry]));
const baseFiles = caseById.get('positive-basic-pt').files;
const baseSemantics = caseById.get('positive-basic-pt').expected.semantics;
const baseAuthoring = toDecisionAuthoring(baseSemantics);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeRepo(prefix, { files = baseFiles, architecture = null } = {}) {
  const repo = mkdtempSync(resolve(tmpdir(), prefix));
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
  writeFileSync(resolve(repo, '.harness/config/project.json'), `${JSON.stringify({ sourceRoots: ['src'] }, null, 2)}\n`);
  for (const [relPath, content] of Object.entries(files)) {
    mkdirSync(dirname(resolve(repo, relPath)), { recursive: true });
    writeFileSync(resolve(repo, relPath), content);
  }
  if (typeof architecture === 'string') writeFileSync(resolve(repo, 'ARCHITECTURE.md'), architecture);
  initGitRepo(repo);
  return repo;
}

function writeContractJson(repo, data) {
  const target = resolve(repo, '.harness/runtime/contract.json');
  writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`);
  return target;
}

function verifyJsonData(repo, data) {
  writeContractJson(repo, data);
  return verifyContract({ repositoryRoot: repo, contractPath: resolve(repo, '.harness/runtime/contract.md') });
}

function projectOutcome(result) {
  const outcome = buildVerifyContractOutcome({ result, dryRun: true });
  return {
    outcome: {
      ok: outcome.ok,
      code: outcome.code,
      fixHint: outcome.fixHint,
      risk: outcome.risk,
      declaredRisk: outcome.declaredRisk,
      inferredRisk: outcome.inferredRisk,
      riskSignals: outcome.riskSignals,
      authorizedPaths: outcome.authorizedPaths,
      scenarioCount: outcome.scenarioCount,
      diagnosticCodes: (outcome.diagnostics ?? []).map((diagnostic) => diagnostic.code ?? null),
      warnings: outcome.warnings,
    },
  };
}

function assertJsonFailure(repo, data, expectedCode, expectedPointer) {
  const result = verifyJsonData(repo, data);
  const outcome = buildVerifyContractOutcome({ result, dryRun: true });
  assert.equal(result.ok, false, `caso deveria falhar (${expectedCode} ${expectedPointer})`);
  assert.equal(outcome.code, expectedCode);
  assert.equal(typeof outcome.fixHint, 'string');
  assert.ok(outcome.fixHint.length > 0, 'fixHint deve ser acionável');
  const primary = (result.diagnostics ?? []).find((diagnostic) => diagnostic.code === expectedCode) ?? result.diagnostics?.[0];
  assert.ok(primary, 'diagnóstico ausente');
  assert.equal(primary.evidence?.field, expectedPointer, `pointer divergente: ${JSON.stringify(primary)}`);
  assert.ok(primary.message.includes(expectedPointer), `mensagem deve conter o pointer ${expectedPointer}: ${primary.message}`);
  return { result, outcome, primary };
}

function minimalContract(over) {
  return {
    authorizedFiles: ['services/persistence.ts'],
    scope: ['Mudar módulo.'],
    scenarios: [
      ['main', 'fluxo', 'dado', 'quando', 'então'],
      ['boundary', 'limite', 'estado', 'quando', 'resultado'],
    ],
    ...over,
  };
}

function assertMissingFileRef(repo, data, field, token) {
  const result = verifyJsonData(repo, data);
  assert.equal(result.ok, false, `deveria falhar: ${token}`);
  assert.ok(
    result.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF'
      && d.evidence?.field === field && d.evidence?.token === token),
    JSON.stringify(result.diagnostics),
  );
}

test('AC-1: contrato JSON válido converge com o corpus congelado', () => {
  const parityIds = [
    'positive-basic-pt',
    'positive-cosmetic-equivalent',
    'positive-new-file',
    'positive-new-file-existing-warning',
    'risk-declared-high',
    'risk-inferred-high-fanout',
  ];
  for (const id of parityIds) {
    const caseDef = caseById.get(id);
    assert.ok(caseDef, `caso ausente no corpus: ${id}`);
    const repo = makeRepo('aegis-contract-json-ac1-', { files: caseDef.files, architecture: caseDef.architecture ?? null });
    try {
      const result = verifyJsonData(repo, toDecisionAuthoring(caseDef.expected.semantics));
      assert.equal(result.contractJsonPath, resolve(repo, '.harness/runtime/contract.json'));
      const projected = projectOutcome(result);
      assert.deepEqual(projected.outcome, caseDef.expected.outcome, `paridade divergente no caso ${id}`);
      assert.equal(result.contractSemanticDigest, caseDef.expected.semanticDigest, `digest divergente em ${id}`);
      assert.deepEqual(contractSemantics(result.contractData), caseDef.expected.semantics, `semântica divergente em ${id}`);
      const parsedAgain = parseContractJson(`${JSON.stringify(toDecisionAuthoring(caseDef.expected.semantics), null, 2)}\n`);
      assert.equal(parsedAgain.ok, true);
      const rendered = renderContractMarkdown(parsedAgain.data);
      assert.equal(rendered, result.contractText, `render divergente em ${id}`);
      assert.equal(renderContractMarkdown(parsedAgain.data), rendered, `render não determinístico em ${id}`);
      assert.ok(rendered.includes('## Casos de prova'));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test('AC-2: validação estrita do JSON com erro por campo', () => {
  const structuralCases = [
    ['{bad', 'CONTRACT_INVALID', '/'],
    [JSON.stringify({ ...baseAuthoring, schema: 'aegis.contract_semantics.v1' }), 'CONTRACT_INVALID', '/schema'],
    [JSON.stringify({ ...baseAuthoring, scope: 'nao-e-lista' }), 'CONTRACT_INVALID', '/scope'],
    [JSON.stringify({ ...baseAuthoring, authorizedPaths: ['src/calc.ts'] }), 'CONTRACT_INVALID', '/authorizedPaths'],
    [JSON.stringify({ ...baseAuthoring, authorizedFiles: [] }), 'CONTRACT_EMPTY_FILES', '/authorizedFiles'],
    [JSON.stringify({ ...baseAuthoring, authorizedFiles: [{ path: 'src/calc.ts', isNew: false }] }), 'CONTRACT_INVALID', '/authorizedFiles/0'],
    [JSON.stringify({ ...baseAuthoring, risk: 'normal' }), 'CONTRACT_INVALID_RISK', '/risk'],
    [JSON.stringify({ ...baseAuthoring, risk: 'critico' }), 'CONTRACT_INVALID_RISK', '/risk'],
    [JSON.stringify({ ...baseAuthoring, scenarios: [baseAuthoring.scenarios[0]] }), 'CONTRACT_INSUFFICIENT_SCENARIOS', '/scenarios'],
    [JSON.stringify({ ...baseAuthoring, scenarios: [['valor positivo', 'valor positivo finito', 'calculateTax é chamado', 'retorna 10% do valor'], baseAuthoring.scenarios[1]] }), 'CONTRACT_INVALID', '/scenarios/0'],
    [JSON.stringify({ ...baseAuthoring, scenarios: [{ id: 'AC-1', kind: 'main', title: 't', given: 'g', when: 'w', then: 't' }, baseAuthoring.scenarios[1]] }), 'CONTRACT_INVALID', '/scenarios/0'],
    [JSON.stringify({ ...baseAuthoring, scenarios: [baseAuthoring.scenarios[0], ['failure', 'valor negativo', 'valor negativo ou NaN', 'calculateTax é chamado', 'retorna\n0']] }), 'CONTRACT_INVALID', '/scenarios/1/4'],
  ];
  for (const [rawText, expectedCode, expectedPointer] of structuralCases) {
    const parsed = parseContractJson(rawText);
    assert.equal(parsed.ok, false, ` deveria rejeitar ${expectedPointer}`);
    const diagnostic = parsed.diagnostics.find((item) => item.code === expectedCode) ?? parsed.diagnostics[0];
    assert.equal(diagnostic.code, expectedCode);
    assert.equal(diagnostic.evidence?.field, expectedPointer);
    assert.ok(diagnostic.message.includes(expectedPointer), diagnostic.message);
    assert.ok(diagnostic.action.includes(expectedPointer), diagnostic.action);
  }
  const repo = makeRepo('aegis-contract-json-ac2-');
  try {
    assertJsonFailure(repo, { ...baseAuthoring, authorizedFiles: ['README.md', ...baseAuthoring.authorizedFiles.slice(1)] }, 'CONTRACT_OUTSIDE_BOUNDARY', '/authorizedFiles/0');
    assertJsonFailure(repo, { ...baseAuthoring, authorizedFiles: ['src/does_not_exist.ts', ...baseAuthoring.authorizedFiles.slice(1)] }, 'CONTRACT_MISSING_FILE_REF', '/authorizedFiles/0');
    assertJsonFailure(repo, { ...baseAuthoring, scope: ['Atualizar `ghostSymbolFn` (`src/calc.ts`) para rejeitar valores negativos (100) na porta `http:8080`.'] }, 'CONTRACT_SYMBOL_NOT_FOUND', '/scope/0');
    assertJsonFailure(repo, { ...baseAuthoring, decisions: ['TBD resolver depois'] }, 'CONTRACT_PENDING_MARKER', '/decisions/0');
    assertJsonFailure(repo, { ...baseAuthoring, risk: 'critico' }, 'CONTRACT_INVALID_RISK', '/risk');

    const archRepo = makeRepo('aegis-contract-json-ac2-arch-', { architecture: '# Arquitetura\n## Regras\n- `NO-EVAL` [hard] [forbid: eval]: Proibido usar eval.\n' });
    try {
      const archRes = verifyJsonData(archRepo, { ...baseAuthoring, scope: ['Ajustar calculateTax em src/calc.ts para usar eval e rejeitar valores negativos (100) na porta http:8080.'] });
      assert.equal(archRes.ok, false);
      const archOutcome = buildVerifyContractOutcome({ result: archRes, dryRun: true });
      assert.equal(archOutcome.code, 'CONTRACT_ARCHITECTURE_VIOLATION');
      const archDiag = archRes.diagnostics.find((item) => item.code === 'CONTRACT_ARCHITECTURE_VIOLATION');
      assert.equal(archDiag?.evidence?.field, '/scope/0');
    } finally {
      rmSync(archRepo, { recursive: true, force: true });
    }
    assert.equal(existsSync(resolve(repo, '.harness/runtime/contract-verified.json')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-3: precedência e integração do JSON canônico', async () => {
  const repo = makeRepo('aegis-contract-json-ac3-');
  try {
    writeContractJson(repo, baseAuthoring);
    const env = humanEnvFor(repo);
    const dry = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    const dryPayload = JSON.parse(dry.stdout);
    assert.equal(dryPayload.ok, true);
    assert.equal(dryPayload.code, 'CONTRACT_DRY_RUN_PASS');
    const renderedPath = resolve(repo, '.harness/runtime/contract.md');
    const stampPath = resolve(repo, '.harness/runtime/contract-verified.json');
    assert.equal(readFileSync(renderedPath, 'utf8'), renderContractMarkdown(parseContractJson(JSON.stringify(baseAuthoring)).data));
    assert.equal(existsSync(stampPath), false, '--dry-run não pode gravar selo');

    writeFileSync(renderedPath, '# contract.md divergente\n## Escopo\n- nada\n');
    const dry2 = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry2.status, 0, dry2.stderr);
    assert.equal(readFileSync(renderedPath, 'utf8'), renderContractMarkdown(parseContractJson(JSON.stringify(baseAuthoring)).data), 'JSON deve prevalecer e regravar o render');

    const sealed = await sealContractInTest(repo, { env });
    assert.equal(sealed.status, 0, sealed.stderr);
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    assert.equal(stamp.schema, CONTRACT_STAMP_SCHEMA);
    const expectedDigest = caseById.get('positive-basic-pt').expected.semanticDigest;
    assert.equal(stamp.contractSemanticDigest, expectedDigest);
    assert.deepEqual(stamp.authorizedPaths, ['src/calc.test.ts', 'src/calc.ts']);
    assert.equal(validateContractStamp({ repositoryRoot: repo, contractPath: renderedPath, stampPath }).ok, true);
    assert.deepEqual(readSafeContract(renderedPath, { repositoryRoot: repo }).data, baseSemantics);

    const trust = deriveTrustState({ repositoryRoot: repo, mode: 'guard' });
    assert.ok(trust.allowedWrites.includes('.harness/runtime/contract.json'));
    assert.equal(trust.allowedWrites.includes('.harness/runtime/contract.md'), false, 'contract.md render é somente leitura no padrão JSON');
    assert.ok(trust.allowedWrites.includes('.harness/runtime/decision.json'));
    assert.ok(trust.allowedWrites.includes('src/calc.ts'));
    const guardAllowed = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: 'src/calc.ts',
      contractPath: renderedPath,
      contractVerifiedPath: stampPath,
    });
    assert.equal(guardAllowed.allowed, true, JSON.stringify(guardAllowed));
    const draftAllowed = evaluateGuardPath({
      repositoryRoot: repo,
      targetPath: '.harness/runtime/contract.json',
      contractPath: renderedPath,
      contractVerifiedPath: stampPath,
    });
    assert.equal(draftAllowed.allowed, true, JSON.stringify(draftAllowed));

    writeFileSync(resolve(repo, '.harness/runtime/contract.json'), '{bad json');
    const badJson = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.notEqual(badJson.status, 0);
    const badPayload = JSON.parse(badJson.stdout);
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.diagnostics[0]?.evidence?.field, '/');

    const mdOnlyRepo = makeRepo('aegis-contract-json-ac3-md-only-');
    try {
      writeFileSync(resolve(mdOnlyRepo, '.harness/runtime/contract.md'), renderContractMarkdown(baseSemantics));
      const mdOnlyRes = verifyContract({ repositoryRoot: mdOnlyRepo, contractPath: resolve(mdOnlyRepo, '.harness/runtime/contract.md') });
      assert.equal(mdOnlyRes.ok, false);
      assert.equal(mdOnlyRes.failureCode, 'CONTRACT_MD_ONLY');
      assert.equal(mdOnlyRes.contractData, null);
    } finally {
      rmSync(mdOnlyRepo, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-4: render somente leitura, determinismo e rejeição de campos derivados', () => {
  const reordered = clone(baseAuthoring);
  reordered.authorizedFiles = [...reordered.authorizedFiles].reverse();
  reordered.outOfScope = [...reordered.outOfScope].reverse();
  const first = parseContractJson(`${JSON.stringify(baseAuthoring, null, 2)}\n`);
  const second = parseContractJson(`${JSON.stringify(reordered, null, 2)}\n`);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(renderContractMarkdown(first.data), renderContractMarkdown(second.data), 'ordem de arquivos/outOfScope não pode alterar o render');
  assert.equal(computeContractSemanticDigest(first.data), caseById.get('positive-basic-pt').expected.semanticDigest);

  const repo = makeRepo('aegis-contract-json-ac4-');
  try {
    writeContractJson(repo, baseAuthoring);
    const contractPath = resolve(repo, '.harness/runtime/contract.md');
    const before = verifyContract({ repositoryRoot: repo, contractPath });
    assert.equal(before.ok, true);
    const digest = before.contractSemanticDigest;
    const rendered = renderContractMarkdown(first.data);
    const env = humanEnvFor(repo);
    const dry = runAegisCli(repo, ['verify-contract', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(readFileSync(contractPath, 'utf8'), rendered);
    writeFileSync(contractPath, '## Escopo\n- contrato manual divergente\n');
    const read = readSafeContract(contractPath, { repositoryRoot: repo });
    assert.equal(read.status, 'OK');
    assert.deepEqual(read.data, first.data);
    assert.equal(read.text, rendered);
    const after = verifyContract({ repositoryRoot: repo, contractPath });
    assert.equal(after.ok, true);
    assert.equal(after.contractSemanticDigest, digest);
    assert.equal(contractSemantics(read.data).scope[0], caseById.get('positive-basic-pt').expected.semantics.scope[0]);

    for (const extra of [
      { ...baseAuthoring, contractSemanticDigest: 'abc' },
      { ...baseAuthoring, authorizedPaths: ['src/calc.ts'] },
      { ...baseAuthoring, schema: 'aegis.contract_semantics.v1' },
    ]) {
      const parsed = parseContractJson(JSON.stringify(extra));
      assert.equal(parsed.ok, false, JSON.stringify(extra));
      assert.equal(parsed.diagnostics[0]?.code, 'CONTRACT_INVALID');
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-5: A1 charset/normalização de caminhos, A13 isNew por item e A8 índice original de decisions', () => {
  // A1/A13 em JSON: authorizedFiles é a única fonte; sem parser de prosa Markdown.
  const filesData = (paths) => ({
    authorizedFiles: paths.map((path) => (typeof path === 'string' ? { path, isNew: false } : path)),
  });
  const repo = makeRepo('aegis-a1a13-', { files: { 'src/café+foo.ts': 'export const café = 1;\n' } });
  try {
    // A1: charset largo (@+~%()[] e Unicode) não trunca na fronteira.
    assert.deepEqual(
      authorizedPathsFromData(filesData(['src/café+foo@bar~baz%20(qux)[id].ts', 'src/(group)/[id]/page.tsx']), ['src'], repo),
      { authorizedPaths: ['src/(group)/[id]/page.tsx', 'src/café+foo@bar~baz%20(qux)[id].ts'], newPaths: [] },
    );
    // A1: ./, // e sub/../ normalizam na fronteira; \\ e ./ na semântica canônica.
    assert.deepEqual(
      authorizedPathsFromData(filesData(['./src//a.ts', 'src/sub/../d.ts']), ['src'], repo).authorizedPaths,
      ['src/a.ts', 'src/d.ts'],
    );
    assert.deepEqual(
      contractSemantics(filesData(['src\\b.ts', './src/c.ts'])).authorizedFiles,
      [{ path: 'src/b.ts', isNew: false }, { path: 'src/c.ts', isNew: false }],
    );
    // A1 fail-closed: prefixo colado não casa subcaminho; crase em authorizedFiles é inválida.
    assert.deepEqual(
      authorizedPathsFromData(filesData(['ésrc/evil.ts', '@src/evil.ts', 'foo/src/evil.ts', 'src/ok.ts']), ['src'], repo).authorizedPaths,
      ['src/ok.ts'],
    );
    const backtick = parseContractJson(JSON.stringify({
      ...clone(baseAuthoring),
      authorizedFiles: ['`src/foo$bar.ts`'],
    }));
    assert.equal(backtick.ok, false);
    assert.ok(backtick.diagnostics.some((d) => d.code === 'CONTRACT_INVALID' && d.evidence?.field === '/authorizedFiles/0'));

    // A13: isNew/":novo" marca só o próprio item, nunca os vizinhos.
    const adjacency = authorizedPathsFromData(filesData([
      { path: 'src/a.ts', isNew: true },
      'src/b.ts',
      'src/c.ts',
      { path: 'src/d.ts', isNew: true },
      'src/e.ts',
    ]), ['src'], repo);
    assert.deepEqual(adjacency.newPaths, ['src/a.ts', 'src/d.ts']);
    const authored = parseContractJson(JSON.stringify({
      ...clone(baseAuthoring),
      authorizedFiles: ['src/a.ts:novo', 'src/b.ts'],
    }));
    assert.equal(authored.ok, true);
    assert.deepEqual(authored.data.authorizedFiles, [
      { path: 'src/a.ts', isNew: true },
      { path: 'src/b.ts', isNew: false },
    ]);
    // Formas naturais do modelo normalizam para isNew (loop medido 2026-12-22).
    for (const form of ['src/a.ts [novo]', 'src/a.ts (novo)', 'novo: src/a.ts', 'src/a.ts:new']) {
      const parsedForm = parseContractJson(JSON.stringify({
        ...clone(baseAuthoring),
        authorizedFiles: [form, 'src/b.ts'],
      }));
      assert.equal(parsedForm.ok, true, form);
      assert.deepEqual(parsedForm.data.authorizedFiles[0], { path: 'src/a.ts', isNew: true }, form);
    }

    // A1/A13 na verificação completa: ref com charset largo resolve inteira e
    // "novo arquivo" em outro item do escopo não isenta arquivo inexistente citado.
    const contract = (scope) => ({
      ...clone(baseAuthoring),
      scope,
      authorizedFiles: ['src/café+foo.ts'],
    });
    assert.equal(verifyJsonData(repo, contract(['Ajustar o módulo café.', 'Criar depois um novo arquivo qualquer.'])).ok, true);
    const distant = verifyJsonData(repo, contract(['Citar src/ausente.ts.', 'Criar depois um novo arquivo qualquer.']));
    assert.equal(distant.ok, false);
    assert.ok(distant.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF' && d.message.includes('src/ausente.ts')));
    const invalid = verifyJsonData(repo, { ...contract(['Ajustar o módulo café.']), authorizedFiles: ['`src/foo$bar.ts`'] });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.diagnostics.some((d) => d.code === 'CONTRACT_INVALID' && d.evidence?.field === '/authorizedFiles/0'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // A8: item inválido filtrado não desloca o ponteiro da decisão seguinte.
  const parsed = parseContractJson(JSON.stringify({
    ...clone(baseAuthoring),
    decisions: [42, 'Manter zero dependências.', 'Risco: alto'],
  }));
  assert.equal(parsed.ok, false);
  const pointers = parsed.diagnostics.map((d) => d.evidence?.field);
  assert.ok(pointers.includes('/decisions/0'), JSON.stringify(pointers));
  assert.ok(pointers.includes('/decisions/2'), JSON.stringify(pointers));
  assert.equal(pointers.includes('/decisions/1'), false);
});

test('kind tipado obrigatório e risco omitido', () => {
  const base = {
    authorizedFiles: ['src/a.ts'], scope: ['Mudar a.'],
    scenarios: [
      ['main', 'fluxo', 'dado', 'quando', 'então'],
      ['invariant', 'nada muda', 'estado', 'refatorar', 'comportamento igual'],
    ],
  };
  const typed = parseContractJson(JSON.stringify(base));
  assert.equal(typed.ok, true, JSON.stringify(typed.diagnostics));
  assert.equal(typed.data.risk, 'normal', 'risco omitido = normal');
  assert.deepEqual(typed.data.scenarios.map((x) => x.kind), ['main', 'invariant']);
  assert.ok(renderContractMarkdown(typed.data).includes('[invariant]'));
  assert.deepEqual(Object.keys(toDecisionAuthoring(typed.data)),
    ['authorizedFiles', 'scope', 'scenarios']);
  assert.equal(toDecisionAuthoring(typed.data).scenarios[1][0], 'invariant');
  assert.deepEqual(toDecisionAuthoring(typed.data), base, 'round-trip da única forma');

  const fourTuple = parseContractJson(JSON.stringify({
    ...base,
    scenarios: [['fluxo', 'dado', 'quando', 'então'], ['limite', 'estado', 'quando', 'resultado']],
  }));
  assert.equal(fourTuple.ok, false, '4-tupla sem kind é rejeitada');

  const badKind = parseContractJson(JSON.stringify({
    ...base,
    scenarios: [['weird', 'fluxo', 'dado', 'quando', 'então'], base.scenarios[1]],
  }));
  assert.equal(badKind.ok, false);
  assert.ok(badKind.diagnostics.some((d) => d.evidence?.field === '/scenarios/0/0'));

  const high = parseContractJson(JSON.stringify({ ...base, risk: 'high' }));
  assert.equal(high.data.risk, 'high');
  assert.deepEqual(Object.keys(toDecisionAuthoring(high.data)).at(-1), 'risk');
});

function runActCli(repo, payload, env = humanEnvFor(repo)) {
  const cli = resolve(import.meta.dirname, '../../../aegis_cli.mjs');
  return spawnSync(process.execPath, [cli, 'act'], {
    cwd: repo,
    env,
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
}

test('AC-1 remover tier_s_check e campo tier do schema de decisão', () => {
  const tierSModulePath = resolve(import.meta.dirname, '../../../lib/tier_s_check.mjs');
  assert.equal(existsSync(tierSModulePath), false, 'tier_s_check.mjs deve ter sido removido');

  const repo = makeRepo('aegis-tier-s-removed-', { files: { 'src/calc.ts': baseFiles['src/calc.ts'] } });
  try {
    const env = humanEnvFor(repo);
    const observed = JSON.parse(runAegisCli(repo, ['observe'], env).stdout);
    assert.equal(observed.action.id, 'start');
    assert.equal(observed.action.context.instruction.includes('tier:"S"'), false);

    const startedRes = runActCli(repo, {
      action: 'start',
      revision: observed.revision,
      payload: { demand: 'Ajustar calculateTax em src/calc.ts.' },
    }, env);
    assert.equal(startedRes.status, 0, startedRes.stderr);
    const started = JSON.parse(startedRes.stdout);
    assert.equal(started.action.id, 'submit_decision');
    assert.equal('tier' in started.action.inputSchema.properties, false);
    assert.equal(started.action.inputSchema.properties.scenarios.minItems, 2);

    const parsed = parseContractJson(JSON.stringify(baseAuthoring));
    assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostics));
    assert.equal('tier' in parsed.data, false);
    assert.equal('tier' in contractSemantics(parsed.data), false);
    assert.equal('tier' in toDecisionAuthoring(parsed.data), false);
    assert.equal(renderContractMarkdown(parsed.data).includes('Tier:'), false);
    writeFileSync(resolve(repo, 'src/calc.test.ts'), baseFiles['src/calc.test.ts']);
    const verified = verifyJsonData(repo, baseAuthoring);
    assert.equal(verified.ok, true, JSON.stringify(verified.diagnostics));
    assert.equal('tier' in verified, false);
    assert.equal('tier' in buildVerifyContractOutcome({ result: verified, dryRun: true }), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('AC-2 rejeitar tier S enviado explicitamente na decisão', () => {
  for (const tierValue of ['S', 'M', null]) {
    const rejected = parseContractJson(JSON.stringify({ ...baseAuthoring, tier: tierValue }));
    assert.equal(rejected.ok, false, `tier=${String(tierValue)} deveria falhar`);
    assert.ok(rejected.diagnostics.some((d) => d.code === 'CONTRACT_INVALID' && d.evidence?.field === '/tier'), JSON.stringify(rejected.diagnostics));
  }
  const singleWithTier = { ...baseAuthoring, tier: 'S', scenarios: [baseAuthoring.scenarios[0]] };
  const singleNoTier = { ...baseAuthoring, scenarios: [baseAuthoring.scenarios[0]] };
  for (const candidate of [singleWithTier, singleNoTier]) {
    const res = parseContractJson(JSON.stringify(candidate));
    assert.equal(res.ok, false);
    assert.ok(res.diagnostics.some((d) => d.code === 'CONTRACT_INSUFFICIENT_SCENARIOS'), JSON.stringify(res.diagnostics));
  }

  const repo = makeRepo('aegis-tier-s-rejected-', { files: { 'src/calc.ts': baseFiles['src/calc.ts'] } });
  try {
    const env = humanEnvFor(repo);
    const observed = JSON.parse(runAegisCli(repo, ['observe'], env).stdout);
    const started = JSON.parse(runActCli(repo, {
      action: 'start',
      revision: observed.revision,
      payload: { demand: 'Ajustar calculateTax em src/calc.ts.' },
    }, env).stdout);
    const submittedRes = runActCli(repo, {
      action: 'submit_decision',
      revision: started.revision,
      payload: { ...baseAuthoring, tier: 'S' },
    }, env);
    assert.notEqual(submittedRes.status, 0);
    const submitted = JSON.parse(submittedRes.stdout);
    assert.ok(submitted.errors.some((e) => e.code === 'INPUT_FIELD_INVALID'), JSON.stringify(submitted.errors));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('prosa com barra sem extensão nem raiz existente não é referência de arquivo (raiz .)', () => {
  // Regressão de rerun CSV em repo governado (2026-12-22): o primeiro submit_decision
  // foi rejeitado por prosa com barra em decisions/scenarios.
  const repo = makeRepo('aegis-prose-slash-', {
    files: {
      'services/persistence.ts': 'export const p = 1;\n',
      'src/existing.ts': 'export const s = 1;\n',
      'state.ts': 'export const state = 1;\n',
    },
  });
  try {
    writeFileSync(resolve(repo, '.harness/config/project.json'),
      `${JSON.stringify({ sourceRoots: ['.'] }, null, 2)}\n`);
    const csvPayload = {
      authorizedFiles: ['services/csvExport.ts:novo', 'services/csvExport.test.ts:novo'],
      decisions: [
        'Reusar decodificação de bitmask e convenções de período existentes (statusTracking/progression) em vez de reinventar formato',
        'Nome do registro: cadastro mais recente → nome de registro apagado → id',
        'Escape CSV padrão RFC (aspas dobradas quando contém vírgula/aspas/quebra)',
        'Ordenação determinística: data, nome, período (Morning, Afternoon, Evening)',
        'Rollback: arquivos novos, sem alteração de persistência ou comportamento existente',
        'Merge por exportedAt > local.lastModified; resultado = max(local.lastModified, exportedAt)',
      ],
      outOfScope: ['services/persistence.ts', 'state.ts', 'formato de persistência', 'UI'],
      scope: [
        'Adicionar services/csvExport.ts com buildHistoryCsv(records, monthlyRecords) pura',
        'Adicionar services/csvExport.test.ts cobrindo cabeçalho, status, tombstones, escape, ordenação, datas inválidas e chaves desconhecidas',
      ],
      scenarios: [
        ['main', 'exportação CSV do histórico', 'records com agendamentos e monthlyRecords com bitmasks válidos', 'chamar buildHistoryCsv', 'cabeçalho exato + linhas ordenadas por data/nome/período com status minúsculo'],
        ['boundary', 'dados inválidos ignorados', 'bitmask com bits em 30/fev e chave de registro desconhecida', 'chamar buildHistoryCsv', 'bits e chaves inválidos não geram linha; registro apagado com histórico entra com nome tombstone ou id'],
      ],
    };
    const accepted = verifyJsonData(repo, csvPayload);
    assert.equal(accepted.ok, true, JSON.stringify(accepted.diagnostics));
    assert.deepEqual(accepted.diagnostics, []);

    // Extensão conhecida em prosa continua validada, mesmo sem raiz existente
    // e mesmo entre parênteses.
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar foo/bar.ts.'] }), '/scope/0', 'foo/bar.ts');
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar (foo/bar.ts).'] }), '/scope/0', '(foo/bar.ts)');
    // Sob diretório existente continua validado, mesmo sem extensão.
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar services/ausente.'] }), '/scope/0', 'services/ausente');
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar (services/ausente).'] }), '/scope/0', '(services/ausente)');
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar src/ausente.ts.'] }), '/scope/0', 'src/ausente.ts');
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar Services/ausente.'] }), '/scope/0', 'Services/ausente');
    // Entre crases continua estrito, mesmo sem extensão nem raiz existente.
    assertMissingFileRef(repo, minimalContract({ scope: ['Citar `foo/bar`.'] }), '/scope/0', 'foo/bar');
    // authorizedFiles continua estrito, mesmo sem extensão nem raiz existente.
    assertMissingFileRef(repo, minimalContract({ authorizedFiles: ['foo/bar'] }), '/authorizedFiles/0', 'foo/bar');
    // Traversal e segmento oculto não viram prosa.
    const traversal = verifyJsonData(repo, minimalContract({ scope: ['Ler ../segredo/arquivo.'] }));
    assert.equal(traversal.ok, false);
    assert.ok(traversal.diagnostics.some((d) => d.code === 'CONTRACT_UNSAFE_FILE_REF'
      && d.evidence?.token === '../segredo/arquivo'), JSON.stringify(traversal.diagnostics));
    assertMissingFileRef(repo, minimalContract({ scope: ['Ler .env/prod.'] }), '/scope/0', '.env/prod');
    // [novo] adjacente continua isentando arquivo a criar.
    assert.equal(verifyJsonData(repo, minimalContract({ scope: ['Adicionar services/novoModulo [novo].'] })).ok, true);
    assert.equal(verifyJsonData(repo, minimalContract({ scope: ['Adicionar foo/bar [novo].'] })).ok, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // Fora da raiz '.' o prefixo já é raiz conhecida: nada é isento, mesmo se
  // o diretório da raiz citada ainda não existe.
  const srcRepo = makeRepo('aegis-prose-slash-src-');
  try {
    const result = verifyJsonData(srcRepo, {
      authorizedFiles: ['src/calc.ts'],
      scope: ['Citar lib/ausente.'],
      scenarios: [
        ['main', 'fluxo', 'dado', 'quando', 'então'],
        ['boundary', 'limite', 'estado', 'quando', 'resultado'],
      ],
    });
    assert.equal(result.ok, false);
    assert.ok(result.diagnostics.some((d) => d.code === 'CONTRACT_MISSING_FILE_REF'
      && d.evidence?.token === 'lib/ausente'), JSON.stringify(result.diagnostics));
  } finally {
    rmSync(srcRepo, { recursive: true, force: true });
  }
});
